// The only file that imports the vendored zongji (vendor/zongji, patched; see vendor/zongji/UPSTREAM.md).
import ZongJi from '../../vendor/zongji/index.js';
import type { ConnectionConfig } from '../args.js';
import {
  ClosedError,
  PrivilegeError,
  PurgedLogsError,
  ReaderError,
  RowImageError,
  TimeoutError,
  UndecodableEventError,
  UndoError,
} from '../errors.js';
import type { Redactor } from '../redact.js';
import type { BinlogPosition } from '../types.js';
import type { BinlogReader, ReaderEvent, StreamControl, StreamRange } from './types.js';

interface AnyEvent {
  getTypeName(): string;
  timestamp: number;
  nextPosition: number;
}
interface RowsEventShape {
  tableId: number;
  numberOfColumns: number;
  columns_present_bitmap?: Buffer;
  columns_present_bitmap2?: Buffer;
  rows: unknown[];
}

const fmt = (p: BinlogPosition) => `${p.file}:${p.position}`;

function allBitsSet(bitmap: Buffer | undefined, count: number): boolean {
  if (!bitmap) return false;
  for (let i = 0; i < count; i++) if (((bitmap[i >> 3] ?? 0) & (1 << (i & 7))) === 0) return false;
  return true;
}

function cmp(a: BinlogPosition, b: BinlogPosition): number {
  const idx = (f: string) => Number(/\.(\d+)$/.exec(f)?.[1] ?? 0);
  return idx(a.file) !== idx(b.file) ? idx(a.file) - idx(b.file) : a.position - b.position;
}

/**
 * zongji gives an event type it has no class for as `Unknown` and does not keep the type code (0.9.0). So an
 * Unknown event is skipped only when the server itself named the event that ends at this exact position as a
 * Stop (type 3, size 0: header only) in SHOW BINLOG EVENTS. Every other Unknown event is refused.
 * Returns to skip the event. Throws otherwise.
 */
export function checkUnknown(evt: { nextPosition: number; size?: number }, at: BinlogPosition, skippable: ReadonlySet<string> | undefined): void {
  if (skippable?.has(fmt(at)) && evt.size === 0) return;
  throw new UndecodableEventError('Unknown', fmt(at), 'Unrecognised binlog event');
}

export interface ReaderSettings {
  tls: boolean | object | undefined;
  allowPublicKeyRetrieval: boolean;
}

export class ZongjiReader implements BinlogReader {
  constructor(
    private readonly config: ConnectionConfig,
    private readonly settings: ReaderSettings,
    private readonly redactor: Redactor,
  ) {}

  probeFileStart(file: string, firstEventEnd: number, ctl: StreamControl): Promise<number> {
    let time: number | undefined;
    const end = { file, position: firstEventEnd };
    return this.run(
      { start: { file, position: 4 }, end, schemas: new Set() },
      (evt) => {
        time ??= evt.timestamp;
      },
      () => undefined,
      ctl,
    ).then(() => {
      if (time === undefined) throw new ReaderError('Could not read the start time of a binary log file');
      return time;
    });
  }

  stream(
    range: StreamRange,
    sink: (e: ReaderEvent) => void,
    ctl: StreamControl,
  ): Promise<void> {
    return this.run(
      range,
      () => undefined,
      (evt, at, _file, z) => this.map(evt, at, z, sink, range.skippable),
      ctl,
    );
  }

  /** Maps one zongji event to ReaderEvents. Throws UndoError for anything undecodable. */
  private map(evt: AnyEvent, at: BinlogPosition, zj: InstanceType<typeof ZongJi>, sink: (e: ReaderEvent) => void, skippable?: ReadonlySet<string>): void {
    const type = evt.getTypeName();
    switch (type) {
      case 'Query': {
        const q = evt as unknown as { query: string; schema: string };
        const sql = q.query.trim();
        if (/^BEGIN$/i.test(sql)) sink({ kind: 'begin', at, timeMs: evt.timestamp });
        else if (/^COMMIT$/i.test(sql)) sink({ kind: 'commit', at, via: 'query' });
        else if (/^ROLLBACK\b/i.test(sql)) sink({ kind: 'rollback', at });
        else if (/^XA\b/i.test(sql)) sink({ kind: 'xa', at });
        else sink({ kind: 'statement', at, schema: q.schema, sql: q.query, timeMs: evt.timestamp });
        return;
      }
      case 'Xid':
        sink({ kind: 'commit', at, via: 'xid' });
        return;
      case 'RowsQuery':
        sink({ kind: 'rowsQuery', at, text: String((evt as unknown as { statement: string }).statement).slice(0, 1024) });
        return;
      case 'WriteRows':
      case 'UpdateRows':
      case 'DeleteRows': {
        const e = evt as unknown as RowsEventShape;
        const entry = zj.tableMap[e.tableId];
        if (!entry) throw new ReaderError('Row event without a table map');
        const full =
          allBitsSet(e.columns_present_bitmap, e.numberOfColumns) &&
          (type !== 'UpdateRows' || allBitsSet(e.columns_present_bitmap2, e.numberOfColumns));
        if (!full) {
          throw new RowImageError(
            `A row event at ${fmt(at)} carries a partial row image; missing columns would read as NULL`,
          );
        }
        const columns = entry.columnSchemas.map((c) => c.COLUMN_NAME);
        // By position, not Object.values: integer-like column names would be reordered.
        const image = (row: unknown): unknown[] => columns.map((c) => (row as Record<string, unknown>)[c]);
        const rows = e.rows.map((r) => {
          if (type === 'UpdateRows') {
            const u = r as { before: unknown; after: unknown };
            return { before: image(u.before), after: image(u.after) };
          }
          return type === 'WriteRows' ? { before: null, after: image(r) } : { before: image(r), after: null };
        });
        sink({
          kind: 'rows',
          at,
          timeMs: evt.timestamp,
          schema: entry.parentSchema,
          table: entry.tableName,
          op: type === 'WriteRows' ? 'insert' : type === 'UpdateRows' ? 'update' : 'delete',
          columns,
          rows,
        });
        return;
      }
      case 'TransactionPayload':
      case 'PartialUpdateRows':
        throw new UndecodableEventError(type, fmt(at), 'The log holds compressed transactions or partial JSON updates that cannot be read');
      case 'Unknown':
        checkUnknown(evt as AnyEvent & { size?: number }, at, skippable);
        return;
      default:
        return;
    }
  }

  private run(
    range: { start: BinlogPosition; end: BinlogPosition; schemas: ReadonlySet<string> },
    onRaw: (evt: AnyEvent) => void,
    onEvent: (evt: AnyEvent, at: BinlogPosition, file: string, zj: InstanceType<typeof ZongJi>) => void,
    ctl: StreamControl,
  ): Promise<void> {
    const { config, settings, redactor } = this;
    return new Promise<void>((resolve, reject) => {
      if (ctl.signal.aborted) return reject(new ClosedError());
      const zj = new ZongJi({
        host: config.host,
        port: config.port,
        user: config.user,
        password: config.password,
        // The best decoding profile the options allow.
        charset: 'UTF8MB4_UNICODE_CI',
        dateStrings: true,
        timezone: 'Z',
        jsonStrings: true,
        decimalNumbers: false,
        ...(settings.tls ? { ssl: settings.tls } : {}),
        ...(settings.allowPublicKeyRetrieval ? { allowPublicKeyRetrieval: true } : {}),
      } as never, { rawValues: { enumSet: true, year: true, text: true, json: true } });
      let currentFile = range.start.file;
      let settled = false;
      let pending: Error | null = null;
      let reachedEnd = false;
      let stopTimer: NodeJS.Timeout | undefined;

      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        clearTimeout(stopTimer);
        ctl.signal.removeEventListener('abort', onAbort);
        if (pending) reject(pending);
        else resolve();
      };
      const stop = (err: Error | null) => {
        if (settled) return;
        if (err && !pending) pending = err;
        if (stopTimer) return;
        stopTimer = setTimeout(() => {
          pending ??= new ReaderError('The binlog connection did not close');
          finish();
        }, 5000);
        try {
          zj.stop();
        } catch (e) {
          pending ??= redactor.wrap(e);
          finish();
        }
      };
      const onAbort = () => stop(new ClosedError());
      ctl.signal.addEventListener('abort', onAbort);
      const timer = setTimeout(() => stop(new TimeoutError(ctl.timeoutMs)), ctl.timeoutMs);
      zj.on('stopped', finish);

      zj.on('error', (err: unknown) => {
        if (reachedEnd) return;
        const e = err as { errno?: number; code?: string; message?: string };
        const text = String(e?.message ?? err);
        if (e?.errno === 1227) stop(new PrivilegeError('REPLICATION SLAVE'));
        else if (e?.errno === 1236 || /Could not find first log file|purged/i.test(text)) stop(new PurgedLogsError(range.start.file));
        else if (/binlog_transaction_compression|binlog_row_value_options/.test(text)) {
          stop(new UndecodableEventError('TransactionPayload', fmt(range.start), 'The log holds events the reader cannot decode'));
        } else stop(redactor.wrap(err));
      });

      zj.on('binlog', (evt: AnyEvent) => {
        if (settled || pending || reachedEnd) return;
        try {
          const type = evt.getTypeName();
          if (type === 'Rotate') {
            currentFile = (evt as unknown as { binlogName: string }).binlogName;
            return;
          }
          if (evt.nextPosition === 0) return; // fake events at dump start
          const at = { file: currentFile, position: evt.nextPosition };
          if (cmp(at, range.end) > 0) {
            reachedEnd = true;
            stop(null);
            return;
          }
          onRaw(evt);
          onEvent(evt, at, currentFile, zj);
          if (cmp(at, range.end) === 0) {
            reachedEnd = true;
            stop(null);
          }
        } catch (err) {
          stop(err instanceof UndoError ? err : redactor.wrap(err));
        }
      });

      try {
        zj.start({
          serverId: ctl.serverId,
          filename: range.start.file,
          position: range.start.position,
          // No includeEvents: every event must advance the position, or the end is never hit.
          ...(range.schemas.size > 0
            ? { includeSchema: Object.fromEntries([...range.schemas].map((s) => [s, true as const])) }
            : {}),
        });
      } catch (err) {
        pending = redactor.wrap(err);
        finish();
      }
    });
  }
}
