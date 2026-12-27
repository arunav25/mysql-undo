import type { RowDataPacket } from 'mysql2/promise';
import { classifyName, STOP } from '../binlog-events.js';
import type { Conn } from '../db/session.js';
import { PrivilegeError, PurgedLogsError, UndecodableEventError, UnsupportedEngineError } from '../errors.js';
import { MemoryMeter } from '../memory.js';
import type { BinlogPosition } from '../types.js';
import { dmlInSchema, statementTouchesTable } from './ddl-match.js';

export interface Sighting {
  kind: 'ddl' | 'dml';
  at: BinlogPosition;
  sql: string;
}

export interface IndexResult {
  sightings: Sighting[];
  /** Schemas of every table in a transaction that touched the requested table, plus the requested schema. */
  schemas: Set<string>;
  relevantTransactions: number;
  /** "file:End_log_pos" of every accepted Stop event. The reader skips an Unknown event only at one of these. */
  skippable: Set<string>;
  /** Notes for FindResult.warnings. */
  warnings: string[];
}

const PAGE = 1000;
const PAGE_BYTES = 512;
export const fileIndex = (f: string): number => Number(/\.(\d+)$/.exec(f)?.[1] ?? NaN);
export const fmtPos = (p: BinlogPosition): string => `${p.file}:${p.position}`;

/** "table_id: 12 (db.t)" -> "db.t" */
function tableOfMap(info: string): string | null {
  return /^table_id: \d+ \((.*)\)$/s.exec(info)?.[1] ?? null;
}

/** A name like `a.b.c` could split at any dot. Return every possible schema part. */
function schemaCandidates(qualified: string): string[] {
  const out: string[] = [];
  for (let i = qualified.indexOf('.'); i >= 0; i = qualified.indexOf('.', i + 1)) out.push(qualified.slice(0, i));
  return out;
}

/**
 * Phase 1. Reads the range with SHOW BINLOG EVENTS, which does not decode rows, so it is not confused by
 * a table whose schema changed. It reports DDL and statement DML that touch the table, the schemas phase 2 must
 * read, and refuses events it cannot reason about. With `ddlOnly` it only reports sightings for the table.
 */
export async function indexScan(
  c: Conn,
  files: string[],
  end: BinlogPosition,
  target: { schema: string; table: string },
  meter: MemoryMeter,
  opts: {
    refuseCompression: boolean;
    from?: number;
    ddlOnly?: boolean;
    countCreateTable?: boolean;
    stopsClean?: boolean;
    /** Collects the names of the tables of `target.schema` that have row events. `target.table` is ignored: no statement is matched. */
    discover?: Set<string>;
  } = { refuseCompression: true },
): Promise<IndexResult> {
  const result: IndexResult = { sightings: [], schemas: new Set([target.schema]), relevantTransactions: 0, skippable: new Set(), warnings: [] };
  const wanted = `${target.schema}.${target.table}`.toLowerCase();
  let group: { tables: string[]; ended: false } | null = null;

  const closeGroup = (via: 'xid' | 'commit' | 'rollback', at: BinlogPosition) => {
    const g = group;
    group = null;
    if (!g || opts.ddlOnly) return;
    const relevant = g.tables.some((t) => t.toLowerCase() === wanted);
    if (!relevant) return;
    if (via === 'rollback') {
      throw new UndecodableEventError('Rollback', fmtPos(at), 'A rolled-back or savepoint transaction in the log cannot be told from a committed one', 'table');
    }
    if (via === 'commit' && g.tables.length > 0) {
      throw new UnsupportedEngineError(`${target.schema}.${target.table}`, 'a non-transactional engine (the group ended in COMMIT without XID)');
    }
    result.relevantTransactions += 1;
    for (const t of g.tables) for (const s of schemaCandidates(t)) result.schemas.add(s);
  };

  // A transaction is written to the log as one unit, so a file cannot end inside one unless the server crashed.
  // Whether the engine kept such a transaction is not shown by the log, so it is never carried into the next file.
  let lastEnd = 4; // End_log_pos of the last event read, to place the error
  const endGroupAtFileBoundary = (prev: string) => {
    const g = group;
    group = null;
    if (!g || opts.ddlOnly) return;
    const lastPos = { file: prev, position: lastEnd };
    if (g.tables.length === 0 || g.tables.some((t) => t.toLowerCase() === wanted)) {
      throw new UndecodableEventError('Group', fmtPos(lastPos), `A transaction has no end where the log file ${prev} ends (the server probably crashed)`, g.tables.length === 0 ? 'range' : 'table');
    }
    result.warnings.push(`A transaction without an end at the end of ${prev} was ignored; it touched no table needed here (server crash?)`);
  };

  for (const [i, file] of files.entries()) {
    if (i > 0) endGroupAtFileBoundary(files[i - 1] as string);
    let from = i === 0 ? (opts.from ?? 4) : 4;
    for (;;) {
      let rows: RowDataPacket[];
      try {
        [rows] = await c.query<RowDataPacket[]>('SHOW BINLOG EVENTS IN ? FROM ? LIMIT 0, ?', [file, from, PAGE]);
      } catch (err) {
        const n = (err as { errno?: number }).errno;
        if (n === 1227) throw new PrivilegeError('REPLICATION SLAVE');
        if (n === 1220 || n === 1236) throw new PurgedLogsError(file);
        throw err;
      }
      if (rows.length === 0) break;
      meter.add(rows.length * PAGE_BYTES, `${file}:${from}`);
      meter.release(rows.length * PAGE_BYTES);
      for (const e of rows) {
        const at: BinlogPosition = { file, position: Number(e.End_log_pos) };
        lastEnd = at.position;
        if (fileIndex(file) === fileIndex(end.file) && at.position > end.position) return finish();
        const type = String(e.Event_type);
        const info = String(e.Info ?? '');
        const known = classifyName(type);
        if (!known) {
          throw new UndecodableEventError(type, fmtPos(at), `The log holds an event of type "${type}" that mysql-undo does not know to be safe`);
        }
        if (known.role === 'refused') {
          throw new UndecodableEventError(type, fmtPos(at), `The log holds an event of type "${type}" that mysql-undo does not know to be safe (${known.why})`);
        }
        if (known === STOP) {
          if (!opts.stopsClean) {
            throw new UndecodableEventError(
              'Stop',
              fmtPos(at),
              'A Stop event ends the log file here, but this server can switch binary logging off after a write error (binlog_error_action=IGNORE_ERROR), so it cannot be told from a clean restart. Changes may be missing from the log',
            );
          }
          result.skippable.add(fmtPos(at));
          continue;
        }
        switch (known.name) {
          case 'Transaction_payload':
            if (opts.refuseCompression) {
              throw new UndecodableEventError('TransactionPayload', fmtPos(at), 'The log holds compressed transactions (binlog_transaction_compression); their rows cannot be read');
            }
            break;
          case 'Update_rows_partial':
            throw new UndecodableEventError('PartialUpdateRows', fmtPos(at), 'The log holds partial JSON updates (binlog_row_value_options=PARTIAL_JSON)');
          case 'Table_map': {
            const name = tableOfMap(info);
            if (name === null) throw new UndecodableEventError('TableMap', fmtPos(at), 'Cannot read a table name');
            group?.tables.push(name);
            if (opts.discover && name.length > target.schema.length && name.slice(0, target.schema.length + 1).toLowerCase() === `${target.schema}.`.toLowerCase()) {
              opts.discover.add(name.slice(target.schema.length + 1));
            }
            break;
          }
          case 'Xid':
            closeGroup('xid', at);
            break;
          case 'XA_prepare':
            if (!opts.ddlOnly && group?.tables.some((t) => t.toLowerCase() === wanted)) {
              throw new UndecodableEventError('XaPrepare', fmtPos(at), 'An XA transaction in the log cannot be classified', 'table');
            }
            group = null;
            break;
          case 'Query': {
            if (/^BEGIN$/i.test(info)) {
              group = { tables: [], ended: false };
            } else if (/^COMMIT$/i.test(info)) {
              closeGroup('commit', at);
            } else if (/^ROLLBACK\b/i.test(info)) {
              closeGroup('rollback', at);
            } else if (/^(SAVEPOINT|RELEASE SAVEPOINT)\b/i.test(info)) {
              // The server logs only the rows that survive a ROLLBACK TO on InnoDB. Nothing to do.
            } else if (/^XA\b/i.test(info)) {
              group = null;
            } else if (opts.discover) {
              // Statement-format DML has no Table_map, so its table cannot be named. It must not be skipped.
              if (dmlInSchema(info, target.schema)) result.sightings.push({ kind: 'dml', at, sql: info.slice(0, 200) });
            } else {
              // Statement-format InnoDB writes are wrapped in BEGIN ... COMMIT, so DML text can sit inside a group.
              const kind = statementTouchesTable(info, target.schema, target.table, { countCreateTable: opts.countCreateTable ?? false });
              if (kind === 'dml' || (kind === 'ddl' && !group)) result.sightings.push({ kind, at, sql: info.slice(0, 200) });
            }
            break;
          }
          default:
            break;
        }
      }
      from = Number(rows[rows.length - 1]?.End_log_pos);
      if (rows.length < PAGE) break;
    }
  }
  return finish();

  function finish(): IndexResult {
    const g = group as { tables: string[] } | null;
    if (!opts.ddlOnly && g?.tables.some((t) => t.toLowerCase() === wanted)) {
      throw new UndecodableEventError('Group', fmtPos(end), 'A transaction has no end before the end position', 'table');
    }
    return result;
  }
}
