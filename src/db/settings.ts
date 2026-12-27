import type { RowDataPacket } from 'mysql2/promise';
import { BinlogDisabledError, PrivilegeError, PurgedLogsError, UnsupportedEngineError, TableNotVisibleError, UndoError } from '../errors.js';
import { createHash } from 'node:crypto';
import type { BinlogPosition, ColumnInfo, TableInfo, UniqueKey } from '../types.js';
import { classifyColumn, type ColumnDef } from '../values.js';
import type { Conn } from './session.js';

export interface ServerSettings {
  logBin: boolean;
  binlogFormat: string;
  binlogRowImage: string;
  serverId: number;
  /** binlog_error_action. IGNORE_ERROR means a Stop event may not come from a clean restart. */
  binlogErrorAction?: string;
}

type Row = RowDataPacket;
const errno = (e: unknown) => (e as { errno?: number }).errno;

/** Reads the global settings. Tests replace this function because the globals cannot be changed. */
export async function readSettings(c: Conn): Promise<ServerSettings> {
  const [rows] = await c.query<Row[]>('SELECT @@log_bin AS log_bin, @@binlog_format AS fmt, @@binlog_row_image AS img, @@server_id AS sid, @@global.binlog_error_action AS bea');
  const r = rows[0];
  return {
    logBin: Number(r?.log_bin) === 1,
    binlogFormat: String(r?.fmt),
    binlogRowImage: String(r?.img),
    serverId: Number(r?.sid),
    ...(r?.bea === undefined || r.bea === null ? {} : { binlogErrorAction: String(r.bea) }),
  };
}

/** A Stop event is the mark of a clean restart only when the server cannot turn the binary log off by itself. */
export const stopsAreClean = (action: string | undefined): boolean => action !== undefined && action !== '' && action.toUpperCase() !== 'IGNORE_ERROR';

/** Reads binlog_error_action for callers that have no settings. A read error means "not clean". */
export async function readStopsClean(c: Conn): Promise<boolean> {
  try {
    const [rows] = await c.query<Row[]>('SELECT @@global.binlog_error_action AS a');
    return stopsAreClean(String(rows[0]?.a));
  } catch {
    return false;
  }
}

/** Where the next event will be written. 8.4 uses SHOW BINARY LOG STATUS, 8.0 uses SHOW MASTER STATUS. */
export async function readPosition(c: Conn): Promise<BinlogPosition> {
  for (const stmt of ['SHOW BINARY LOG STATUS', 'SHOW MASTER STATUS']) {
    try {
      const [rows] = await c.query<Row[]>(stmt);
      const r = rows[0];
      if (!r) throw new BinlogDisabledError();
      return { file: String(r.File), position: Number(r.Position) };
    } catch (err) {
      if (err instanceof UndoError) throw err;
      if (errno(err) === 1227) throw new PrivilegeError('REPLICATION CLIENT');
      if (errno(err) !== 1064) throw err;
    }
  }
  throw new BinlogDisabledError();
}

export async function readServerClockMs(c: Conn): Promise<number> {
  const [rows] = await c.query<Row[]>('SELECT UNIX_TIMESTAMP(NOW(6)) AS now');
  return Math.round(Number(rows[0]?.now) * 1000);
}

export async function listLogs(c: Conn): Promise<string[]> {
  try {
    const [rows] = await c.query<Row[]>('SHOW BINARY LOGS');
    return rows.map((r) => String(r.Log_name));
  } catch (err) {
    if (errno(err) === 1227) throw new PrivilegeError('REPLICATION CLIENT');
    throw err;
  }
}

/** End_log_pos of the first event of a file (its Format_description). Needs REPLICATION SLAVE. */
export async function firstEventEnd(c: Conn, file: string): Promise<number> {
  try {
    const [rows] = await c.query<Row[]>('SHOW BINLOG EVENTS IN ? LIMIT 0, 1', [file]);
    if (!rows[0]) throw new PurgedLogsError(file);
    return Number(rows[0].End_log_pos);
  } catch (err) {
    if (errno(err) === 1227) throw new PrivilegeError('REPLICATION SLAVE');
    if (errno(err) === 1220 || errno(err) === 1236) throw new PurgedLogsError(file);
    throw err;
  }
}

/** server_ids of reporting replicas, so the dump does not reuse one. */
export async function replicaIds(c: Conn): Promise<Set<number>> {
  const [rows] = await c.query<Row[]>('SHOW REPLICAS');
  return new Set(rows.map((r) => Number(r.Server_Id)));
}

export async function tableVisible(c: Conn, schema: string, table: string): Promise<boolean> {
  const [rows] = await c.query<Row[]>('SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', [schema, table]);
  return Number(rows[0]?.n) > 0;
}

/** Column definitions, engine, key, triggers and cascading foreign keys of one table, as it is now. */
export async function readTable(c: Conn, schema: string, table: string): Promise<{ info: TableInfo; defs: ColumnDef[]; triggers: string[]; cascades: string[] }> {
  const [cols] = await c.query<Row[]>(
    `SELECT COLUMN_NAME, DATA_TYPE, COLUMN_TYPE, CHARACTER_SET_NAME, COLLATION_NAME, GENERATION_EXPRESSION, EXTRA, IS_NULLABLE, COLUMN_KEY
     FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
    [schema, table],
  );
  if (cols.length === 0) throw new TableNotVisibleError(schema, table);
  const [eng] = await c.query<Row[]>('SELECT ENGINE, CREATE_TIME FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', [schema, table]);
  const engine = String(eng[0]?.ENGINE ?? '');
  const [idx] = await c.query<Row[]>(
    `SELECT INDEX_NAME, NON_UNIQUE, SEQ_IN_INDEX, COLUMN_NAME, SUB_PART, IS_VISIBLE
     FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY INDEX_NAME, SEQ_IN_INDEX`,
    [schema, table],
  );
  const defs: ColumnDef[] = cols.map((r) => ({
    name: String(r.COLUMN_NAME),
    dataType: String(r.DATA_TYPE),
    columnType: String(r.COLUMN_TYPE),
    charset: r.CHARACTER_SET_NAME === null ? null : String(r.CHARACTER_SET_NAME),
  }));
  const columns: ColumnInfo[] = cols.map((r, i) => {
    const def = defs[i] as ColumnDef;
    const ex = classifyColumn(def);
    return {
      name: def.name,
      type: def.columnType,
      dataType: def.dataType,
      charset: def.charset,
      nullable: String(r.IS_NULLABLE) === 'YES',
      generated: /GENERATED/i.test(String(r.EXTRA)),
      collation: r.COLLATION_NAME === null ? null : String(r.COLLATION_NAME),
      generationExpression: r.GENERATION_EXPRESSION === null || r.GENERATION_EXPRESSION === '' ? null : String(r.GENERATION_EXPRESSION),
      exactness: ex.exactness,
      ...(ex.reason ? { reason: ex.reason } : {}),
    };
  });
  const [trg] = await c.query<Row[]>('SELECT TRIGGER_NAME FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA = ? AND EVENT_OBJECT_TABLE = ?', [schema, table]);
  const [fk] = await c.query<Row[]>(
    `SELECT CONSTRAINT_NAME FROM information_schema.REFERENTIAL_CONSTRAINTS
     WHERE REFERENCED_TABLE_NAME = ? AND UNIQUE_CONSTRAINT_SCHEMA = ?
       AND (DELETE_RULE IN ('CASCADE','SET NULL','SET DEFAULT') OR UPDATE_RULE IN ('CASCADE','SET NULL','SET DEFAULT'))`,
    [table, schema],
  );
  const uniqueKeys = buildUniqueKeys(idx, columns);
  const fingerprint = createHash('sha256')
    .update(
      JSON.stringify({
        engine,
        createTime: eng[0]?.CREATE_TIME === null || eng[0]?.CREATE_TIME === undefined ? null : String(eng[0].CREATE_TIME),
        columns: cols.map((r, i) => [i, r.COLUMN_NAME, r.COLUMN_TYPE, r.CHARACTER_SET_NAME, r.COLLATION_NAME, r.IS_NULLABLE, r.EXTRA, r.GENERATION_EXPRESSION]),
        indexes: idx.map((r) => [r.INDEX_NAME, r.NON_UNIQUE, r.SEQ_IN_INDEX, r.COLUMN_NAME, r.SUB_PART, r.IS_VISIBLE]),
      }),
    )
    .digest('hex');
  return {
    info: {
      schema,
      table,
      engine,
      columns,
      primaryKey: cols.filter((r) => String(r.COLUMN_KEY) === 'PRI').map((r) => String(r.COLUMN_NAME)),
      fingerprint,
      uniqueKeys,
    },
    defs,
    triggers: trg.map((r) => String(r.TRIGGER_NAME)),
    cascades: fk.map((r) => String(r.CONSTRAINT_NAME)),
  };
}

export function assertInnoDb(info: TableInfo): void {
  if (info.engine.toLowerCase() !== 'innodb') throw new UnsupportedEngineError(`${info.schema}.${info.table}`, info.engine || 'unknown');
}

function buildUniqueKeys(rows: Row[], columns: ColumnInfo[]): UniqueKey[] {
  const nullable = new Map(columns.map((c) => [c.name, c.nullable]));
  const byName = new Map<string, UniqueKey>();
  for (const r of rows) {
    if (Number(r.NON_UNIQUE) !== 0) continue;
    const name = String(r.INDEX_NAME);
    const key = byName.get(name) ?? { name, columns: [], nullable: false, prefix: false, expression: false };
    byName.set(name, key);
    if (r.COLUMN_NAME === null) {
      key.expression = true;
    } else {
      key.columns.push(String(r.COLUMN_NAME));
      if (nullable.get(String(r.COLUMN_NAME)) !== false) key.nullable = true;
    }
    if (r.SUB_PART !== null) key.prefix = true;
  }
  return [...byName.values()].sort((a, b) => Number(b.name === 'PRIMARY') - Number(a.name === 'PRIMARY'));
}

/** Settings that only doctor reads. Each is read on its own, so a variable that this server version lacks gives `undefined`. */
export interface DoctorSettings {
  binlogTransactionCompression?: boolean;
  binlogRowValueOptions?: string;
  binlogExpireLogsSeconds?: number;
  /** Removed in 8.4. */
  expireLogsDays?: number;
  binlogExpireLogsAutoPurge?: boolean;
}

async function optionalVariable(c: Conn, name: string): Promise<string | undefined> {
  try {
    const [rows] = await c.query<Row[]>(`SELECT @@global.${name} AS v`);
    const v = rows[0]?.v;
    return v === undefined || v === null ? undefined : String(v);
  } catch (err) {
    if (errno(err) === 1193) return undefined; // unknown system variable
    throw err;
  }
}

const isOn = (v: string): boolean => v === '1' || v.toUpperCase() === 'ON';

/** Tests replace this function through a hook, because the globals cannot be changed. */
export async function readDoctorSettings(c: Conn): Promise<DoctorSettings> {
  const out: DoctorSettings = {};
  const comp = await optionalVariable(c, 'binlog_transaction_compression');
  if (comp !== undefined) out.binlogTransactionCompression = isOn(comp);
  const rvo = await optionalVariable(c, 'binlog_row_value_options');
  if (rvo !== undefined) out.binlogRowValueOptions = rvo;
  const sec = await optionalVariable(c, 'binlog_expire_logs_seconds');
  if (sec !== undefined) out.binlogExpireLogsSeconds = Number(sec);
  const days = await optionalVariable(c, 'expire_logs_days');
  if (days !== undefined) out.expireLogsDays = Number(days);
  const auto = await optionalVariable(c, 'binlog_expire_logs_auto_purge');
  if (auto !== undefined) out.binlogExpireLogsAutoPurge = isOn(auto);
  return out;
}
