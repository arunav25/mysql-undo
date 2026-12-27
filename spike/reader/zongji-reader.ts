// The only file that imports @vlasky/zongji.
import { randomInt } from 'node:crypto';
import ZongJi from '@vlasky/zongji';
import { parseUri } from './connection.js';
import { comparePositions } from './position.js';
import { redact, secretsOf, toRefusal } from '../safety/redact.js';
import {
  ReaderRefusal,
  type BinlogPosition,
  type DdlSighting,
  type RangeScan,
  type RowImage,
  type ScanOptions,
} from './types.js';

// Not exported by zongji's typings: the events carry the columns-present bitmaps.
interface RowsEventShape {
  tableId: number;
  numberOfColumns: number;
  columns_present_bitmap?: Buffer;
  columns_present_bitmap2?: Buffer;
  rows: Array<RowImage | { before: RowImage; after: RowImage }>;
}
interface AnyEvent {
  getTypeName(): string;
  timestamp: number;
  nextPosition: number;
}

const TRANSACTION_CONTROL = /^\s*(BEGIN|COMMIT|ROLLBACK|SAVEPOINT\b.*|RELEASE\b.*|XA\b.*)\s*;?\s*$/i;

function allBitsSet(bitmap: Buffer | undefined, count: number): boolean {
  if (!bitmap) return false;
  for (let i = 0; i < count; i++) {
    if (((bitmap[i >> 3] ?? 0) & (1 << (i & 7))) === 0) return false;
  }
  return true;
}

function profileOptions(profile: ScanOptions['profile']): Record<string, unknown> {
  const strict = { dateStrings: true, timezone: 'Z', jsonStrings: true, decimalNumbers: false };
  if (profile === 'strict') return strict;
  if (profile === 'strict-utf8mb4') return { ...strict, charset: 'UTF8MB4_UNICODE_CI' };
  return {};
}

/**
 * Reads binlog events from `start` and stops at `end`. Never tails.
 * Rejects with ReaderRefusal; the message never holds the URI or the password.
 */
export async function scanRange(o: ScanOptions): Promise<RangeScan> {
  const secrets = secretsOf(o.uri);
  const serverId = o.serverId ?? randomInt(1_000_000_000, 4_000_000_000);
  const scan: RangeScan = {
    emitted: 0,
    ignoredBeyondEnd: 0,
    lastEnd: null,
    ddl: [],
    rowsQuery: [],
    rowEventsSeen: 0,
    tableMapsSeen: 0,
    eventTimestampsMs: [],
    serverId,
    stoppedBy: 'end-position',
  };

  const order = comparePositions(o.start, o.end);
  if (order > 0) throw new ReaderRefusal('reader-error', 'Invalid range: start is after end');
  if (order === 0) return { ...scan, stoppedBy: 'empty-range' };

  const parts = parseUri(o.uri);
  const zongji = new ZongJi({ ...parts, ...profileOptions(o.profile), ...(o.allowPublicKeyRetrieval ? { allowPublicKeyRetrieval: true } : {}) });
  let currentFile = o.start.file;

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    let stopTimer: NodeJS.Timeout | undefined;
    let pending: ReaderRefusal | null = null;
    // Set once the whole range was handled. Packets that were already received after the end are
    // still parsed by the driver while it closes; errors from those events are not about the range.
    let reachedEnd = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(stopTimer);
      if (pending) reject(pending);
      else resolve();
    };
    // Ask zongji to stop. The promise settles on 'stopped', or fails after 5 s.
    const stop = (refusal: ReaderRefusal | null) => {
      if (settled) return;
      if (refusal && !pending) pending = refusal;
      if (stopTimer) return;
      stopTimer = setTimeout(() => {
        pending ??= new ReaderRefusal('stop-failed', 'The binlog connection did not close');
        finish();
      }, 5_000);
      try {
        zongji.stop();
      } catch (err) {
        pending ??= toRefusal(err, secrets);
        finish();
      }
    };
    zongji.on('stopped', finish);

    const timer = setTimeout(
      () =>
        stop(
          new ReaderRefusal(
            'timeout',
            `Timed out after ${(o.timeoutMs ?? 60_000) / 1000} s before reaching the end position ${o.end.file}:${o.end.position}`,
          ),
        ),
      o.timeoutMs ?? 60_000,
    );

    zongji.on('error', (err: unknown) => {
      if (reachedEnd) return;
      const text = String((err as Error)?.message ?? err);
      if (/binlog_transaction_compression|binlog_row_value_options/.test(text)) {
        stop(
          new ReaderRefusal(
            'unsupported-event',
            `The server sent events the reader cannot decode: ${redact(text, secrets)}. Row changes would be lost`,
          ),
        );
      } else {
        stop(toRefusal(err, secrets));
      }
    });

    zongji.on('binlog', (evt: AnyEvent) => {
      if (settled || pending || reachedEnd) return;
      try {
        const type = evt.getTypeName();
        if (type === 'Rotate') {
          currentFile = (evt as unknown as { binlogName: string }).binlogName;
          return;
        }
        // The fake events at dump start carry position 0: they are not part of the range.
        if (evt.nextPosition === 0) return;
        const end: BinlogPosition = { file: currentFile, position: evt.nextPosition };
        if (comparePositions(end, o.end) > 0) {
          scan.ignoredBeyondEnd += 1;
          reachedEnd = true;
          stop(null);
          return;
        }
        scan.lastEnd = end;
        scan.eventTimestampsMs.push(evt.timestamp);
        handle(type, evt, end);
        if (comparePositions(end, o.end) === 0) {
          reachedEnd = true;
          stop(null);
        }
      } catch (err) {
        stop(toRefusal(err, secrets));
      }
    });

    const handle = (type: string, evt: AnyEvent, end: BinlogPosition) => {
      switch (type) {
        case 'TableMap':
          scan.tableMapsSeen += 1;
          return;
        case 'WriteRows':
        case 'UpdateRows':
        case 'DeleteRows': {
          scan.rowEventsSeen += 1;
          const e = evt as unknown as RowsEventShape;
          const entry = zongji.tableMap[e.tableId];
          if (!entry) throw new ReaderRefusal('reader-error', 'Row event without a table map');
          if (!o.unsafeAllowPartialImages) {
            const ok =
              allBitsSet(e.columns_present_bitmap, e.numberOfColumns) &&
              (type !== 'UpdateRows' || allBitsSet(e.columns_present_bitmap2, e.numberOfColumns));
            if (!ok) {
              throw new ReaderRefusal(
                'row-image-not-full',
                'A row event carries a partial row image (binlog_row_image is not FULL for that statement). Refusing: missing columns would read as NULL',
              );
            }
          }
          if (o.schemas && !o.schemas.has(entry.parentSchema)) return;
          for (const row of e.rows) {
            const change = {
              schema: entry.parentSchema,
              table: entry.tableName,
              end,
              timestampMs: evt.timestamp,
            };
            if (type === 'UpdateRows') {
              const r = row as { before: RowImage; after: RowImage };
              o.onChange({ ...change, op: 'update', before: r.before, after: r.after });
            } else if (type === 'WriteRows') {
              o.onChange({ ...change, op: 'insert', before: null, after: row as RowImage });
            } else {
              o.onChange({ ...change, op: 'delete', before: row as RowImage, after: null });
            }
            scan.emitted += 1;
          }
          return;
        }
        case 'Query': {
          const q = evt as unknown as { query: string; schema: string };
          if (!TRANSACTION_CONTROL.test(q.query)) {
            const d: DdlSighting = { end, schema: q.schema, sql: q.query.slice(0, 200) };
            scan.ddl.push(d);
          }
          return;
        }
        case 'RowsQuery':
          scan.rowsQuery.push((evt as unknown as { statement: string }).statement);
          return;
        case 'TransactionPayload':
        case 'PartialUpdateRows':
          // zongji reports these through an 'error' event, once. Refuse here too in case it did not.
          throw new ReaderRefusal(
            'unsupported-event',
            `The server sent a ${type} event the reader cannot decode. Row changes would be lost`,
          );
        case 'Unknown':
          throw new ReaderRefusal(
            'unknown-event',
            'Unrecognised binlog event in the requested range; refusing instead of skipping it',
          );
        default:
          return; // Format, Xid, Gtid, PreviousGtids, ...: no row data
      }
    };

    try {
      zongji.start({
        serverId,
        filename: o.start.file,
        position: o.start.position,
        // No includeEvents filter: every event advances the position, so the end is always hit.
        // includeSchema skips the TableMap (and so the metadata fetch and the rows) of other databases.
        // Without it, a table dropped since the event makes the whole read fail with "Insufficient permissions".
        ...(o.schemas ? { includeSchema: Object.fromEntries([...o.schemas].map((db) => [db, true as const])) } : {}),
      });
    } catch (err) {
      pending = toRefusal(err, secrets);
      finish();
    }
  });
  return scan;
}
