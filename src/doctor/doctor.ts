import type { RowDataPacket } from 'mysql2/promise';
import type { Conn } from '../db/session.js';
import { readSettings, type DoctorSettings, type ServerSettings } from '../db/settings.js';
import type { DoctorCheck, DoctorResult, DoctorStatus } from '../types.js';
import { grantStatement, UNQUOTABLE_NOTE } from './grants.js';

export interface DoctorDeps {
  readSettings?: (c: Conn) => Promise<ServerSettings>;
  readDoctorSettings: (c: Conn) => Promise<DoctorSettings>;
  /** The database of the URI. */
  schema: string | undefined;
}

type Row = RowDataPacket;
const errnoOf = (e: unknown) => (e as { errno?: number }).errno;
const DAY_S = 86_400;
/** At most this many tables are probed for SELECT. */
const PROBE_TABLES = 20;

const persist = (name: string, value: string): string[] => [`SET PERSIST ${name} = ${value};`];

/** Describes retention in words. */
function human(seconds: number): string {
  if (seconds % DAY_S === 0) return `${seconds / DAY_S} day(s)`;
  if (seconds >= 3600) return `${(seconds / 3600).toFixed(1)} hours`;
  return `${seconds} s`;
}

export function settingChecks(s: ServerSettings, d: DoctorSettings): DoctorCheck[] {
  const checks: DoctorCheck[] = [];
  const add = (c: Omit<DoctorCheck, 'kind' | 'needed'> & { kind?: DoctorCheck['kind']; needed?: DoctorCheck['needed'] }) =>
    checks.push({ kind: 'setting', needed: 'find', ...c });

  add({
    id: 'log_bin',
    status: s.logBin ? 'pass' : 'fail',
    found: s.logBin ? 'ON' : 'OFF',
    expected: 'ON',
    ...(s.logBin ? {} : { note: 'Binary logging is off, so there is nothing to read.', fix: ['[mysqld]', 'log_bin = ON', '-- then restart the server. MySQL 8.0 and 8.4 have it on by default: look for skip-log-bin or disable_log_bin.'] }),
  });
  const fmt = s.binlogFormat.toUpperCase();
  add({
    id: 'binlog_format',
    status: fmt === 'ROW' ? 'pass' : 'fail',
    found: s.binlogFormat,
    expected: 'ROW',
    ...(fmt === 'ROW' ? {} : { fix: persist('binlog_format', "'ROW'"), note: 'Only changes made after the setting are readable. The setting is deprecated in 8.4 but still writable.' }),
  });
  const img = s.binlogRowImage.toUpperCase();
  add({
    id: 'binlog_row_image',
    status: img === 'FULL' ? 'pass' : 'fail',
    found: s.binlogRowImage,
    expected: 'FULL',
    ...(img === 'FULL' ? {} : { fix: persist('binlog_row_image', "'FULL'"), note: 'Only changes made after the setting are readable.' }),
  });
  if (d.binlogTransactionCompression !== undefined) {
    add({
      id: 'binlog_transaction_compression',
      status: d.binlogTransactionCompression ? 'fail' : 'pass',
      found: d.binlogTransactionCompression ? 'ON' : 'OFF',
      expected: 'OFF',
      ...(d.binlogTransactionCompression ? { fix: persist('binlog_transaction_compression', 'OFF'), note: 'Compressed transactions are refused: their rows cannot be read.' } : {}),
    });
  }
  if (d.binlogRowValueOptions !== undefined) {
    const partial = /PARTIAL_JSON/i.test(d.binlogRowValueOptions);
    add({
      id: 'binlog_row_value_options',
      status: partial ? 'fail' : 'pass',
      found: d.binlogRowValueOptions === '' ? "''" : d.binlogRowValueOptions,
      expected: "'' (no PARTIAL_JSON)",
      ...(partial ? { fix: persist('binlog_row_value_options', "''"), note: 'Partial JSON updates are refused: the full row is not in the log.' } : {}),
    });
  }
  if (s.binlogErrorAction !== undefined) {
    const ignore = s.binlogErrorAction.toUpperCase() === 'IGNORE_ERROR';
    add({
      id: 'binlog_error_action',
      status: ignore ? 'warn' : 'pass',
      found: s.binlogErrorAction,
      expected: 'ABORT_SERVER',
      ...(ignore ? { fix: persist('binlog_error_action', "'ABORT_SERVER'"), note: 'With IGNORE_ERROR the server can stop logging after a write error, so a Stop event in the log cannot be trusted and find refuses it.' } : {}),
    });
  }
  checks.push(retentionCheck(d));
  return checks;
}

/** Zero means "never expire", the best case for undo, so it passes. Only a short expiry warns. */
function retentionCheck(d: DoctorSettings): DoctorCheck {
  const base = { id: 'retention' as const, kind: 'setting' as const, needed: 'find' as const, expected: 'at least 1 day (binlog_expire_logs_seconds >= 86400)' };
  const candidates = [d.binlogExpireLogsSeconds, d.expireLogsDays === undefined ? undefined : d.expireLogsDays * DAY_S].filter((x): x is number => x !== undefined && x > 0);
  if (d.binlogExpireLogsSeconds === undefined && d.expireLogsDays === undefined) {
    return { ...base, status: 'unknown', found: 'not readable', note: 'The retention settings could not be read.' };
  }
  if (d.binlogExpireLogsAutoPurge === false) {
    return { ...base, status: 'pass', found: 'automatic purge is off', note: 'Logs are never deleted automatically. Watch the disk space.' };
  }
  if (candidates.length === 0) {
    return { ...base, status: 'pass', found: 'never expires (0)', note: 'Logs are never deleted automatically. Watch the disk space.' };
  }
  const eff = Math.min(...candidates);
  if (eff < DAY_S) {
    return {
      ...base,
      status: 'warn',
      found: human(eff),
      note: `Undo can reach back only ${human(eff)}: older changes are purged.`,
      fix: persist('binlog_expire_logs_seconds', '604800'),
    };
  }
  return { ...base, status: 'pass', found: human(eff) };
}

async function scalar(c: Conn, sql: string, col: string): Promise<string> {
  const [rows] = await c.query<Row[]>(sql);
  return String(rows[0]?.[col] ?? '');
}

/** All reads. Nothing here writes, and nothing changes a global. */
export async function runDoctor(c: Conn, deps: DoctorDeps): Promise<DoctorResult> {
  const settings = await (deps.readSettings ?? readSettings)(c);
  const extra = await deps.readDoctorSettings(c);
  const serverVersion = await scalar(c, 'SELECT VERSION() AS v', 'v');
  const account = await scalar(c, 'SELECT CURRENT_USER() AS u', 'u');
  const checks = settingChecks(settings, extra);
  checks.push(...(await privilegeChecks(c, account, deps.schema)));
  checks.push(await tlsCheck(c));
  return { ok: checks.every((k) => k.status !== 'fail'), serverVersion, account, schema: deps.schema ?? null, checks };
}

async function probe(c: Conn, sql: string): Promise<'ok' | 'denied' | { error: number | undefined }> {
  try {
    await c.query(sql);
    return 'ok';
  } catch (err) {
    return errnoOf(err) === 1227 ? 'denied' : { error: errnoOf(err) };
  }
}

function privilegeCheck(id: 'priv_replication_client' | 'priv_replication_slave', priv: string, p: Awaited<ReturnType<typeof probe>>, account: string): DoctorCheck {
  const base = { id, kind: 'privilege' as const, needed: 'find' as const, expected: priv };
  if (p === 'ok') return { ...base, status: 'pass', found: 'granted' };
  if (p === 'denied') return grantFix({ ...base, status: 'fail', found: 'missing' }, [priv], 'global', account);
  return { ...base, status: 'unknown', found: 'not checked', note: `The check failed with error ${p.error ?? 'unknown'}; the server may have binary logging off.` };
}

function grantFix(check: DoctorCheck, privileges: string[], scope: { schema: string } | 'global', account: string, label?: string): DoctorCheck {
  const g = grantStatement(privileges, scope, account);
  return g
    ? { ...check, fix: [...(label ? [label] : []), g] }
    : { ...check, note: [check.note, UNQUOTABLE_NOTE].filter(Boolean).join(' ') };
}

async function privilegeChecks(c: Conn, account: string, schema: string | undefined): Promise<DoctorCheck[]> {
  const out: DoctorCheck[] = [];
  out.push(privilegeCheck('priv_replication_client', 'REPLICATION CLIENT', await probe(c, 'SHOW BINARY LOGS'), account));
  out.push(privilegeCheck('priv_replication_slave', 'REPLICATION SLAVE', await probe(c, 'SHOW BINLOG EVENTS LIMIT 0, 1'), account));
  out.push(await selectCheck(c, account, schema));
  out.push(await writeCheck(c, account, schema));
  return out;
}

async function selectCheck(c: Conn, account: string, schema: string | undefined): Promise<DoctorCheck> {
  const base = { id: 'priv_select' as const, kind: 'privilege' as const, needed: 'find' as const, expected: 'SELECT on the tables to undo' };
  if (!schema) {
    return { ...base, status: 'unknown', found: 'no database in the URL', note: 'Give a database in the URL (mysql://user@host/db) to check SELECT.' };
  }
  const [tables] = await c.query<Row[]>('SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME LIMIT ?', [schema, PROBE_TABLES]);
  let readable = 0;
  for (const t of tables) {
    const q = `SELECT 1 FROM ${c.escapeId(schema)}.${c.escapeId(String(t.t))} LIMIT 0`;
    try {
      await c.query(q);
      readable += 1;
    } catch (err) {
      if (errnoOf(err) !== 1142 && errnoOf(err) !== 1143 && errnoOf(err) !== 1044) throw err;
    }
  }
  if (tables.length > 0 && readable === tables.length) return { ...base, status: 'pass', found: `${readable} table(s) readable in ${schema}` };
  if (readable > 0) {
    return { ...base, status: 'unknown', found: `${readable} of ${tables.length} tables readable in ${schema}`, note: 'Table-level grants cover only some tables. Undo works for the readable ones.' };
  }
  if (tables.length === 0) {
    const global = await scalar(c, "SELECT COUNT(*) AS n FROM information_schema.USER_PRIVILEGES WHERE PRIVILEGE_TYPE = 'SELECT' AND GRANTEE = CONCAT(QUOTE(SUBSTRING_INDEX(CURRENT_USER(), '@', 1)), '@', QUOTE(SUBSTRING_INDEX(CURRENT_USER(), '@', -1)))", 'n').catch(() => '0');
    if (Number(global) > 0) return { ...base, status: 'pass', found: 'global SELECT (the schema has no tables)' };
  }
  return grantFix({ ...base, status: 'fail', found: tables.length === 0 ? `no table of ${schema} is visible` : `no table of ${schema} is readable` }, ['SELECT'], { schema }, account);
}

async function writeCheck(c: Conn, account: string, schema: string | undefined): Promise<DoctorCheck> {
  const base = { id: 'priv_write' as const, kind: 'privilege' as const, needed: 'apply' as const, expected: 'INSERT, UPDATE, DELETE (needed only to apply)' };
  const unknown = (note: string): DoctorCheck => ({ ...base, status: 'unknown', found: 'not proven', note });
  const want = ['INSERT', 'UPDATE', 'DELETE'];
  const held = new Set<string>();
  const grantee = "CONCAT(QUOTE(SUBSTRING_INDEX(CURRENT_USER(), '@', 1)), '@', QUOTE(SUBSTRING_INDEX(CURRENT_USER(), '@', -1)))";
  try {
    const [g] = await c.query<Row[]>(`SELECT PRIVILEGE_TYPE AS p FROM information_schema.USER_PRIVILEGES WHERE GRANTEE = ${grantee}`);
    for (const r of g) held.add(String(r.p));
    if (schema) {
      const [s] = await c.query<Row[]>(
        `SELECT PRIVILEGE_TYPE AS p FROM information_schema.SCHEMA_PRIVILEGES WHERE GRANTEE = ${grantee} AND REPLACE(TABLE_SCHEMA, '\\\\', '') = ?`,
        [schema],
      );
      for (const r of s) held.add(String(r.p));
    }
  } catch (err) {
    if (errnoOf(err) === undefined) throw err;
    return unknown('The grants could not be read.');
  }
  const label = '-- only needed for apply:';
  if (want.every((p) => held.has(p))) return { ...base, status: 'pass', found: 'INSERT, UPDATE, DELETE granted' };
  const missing = want.filter((p) => !held.has(p));
  const result = unknown('Cannot be proven without writing. Roles and table-level grants are not checked.');
  const out: DoctorCheck = { ...result, found: `${missing.join(', ')} not found in the account grants` };
  return schema ? grantFix(out, want, { schema }, account, label) : out;
}

async function tlsCheck(c: Conn): Promise<DoctorCheck> {
  const base = { id: 'tls' as const, kind: 'advice' as const, needed: 'advice' as const, expected: 'an encrypted connection' };
  const [rows] = await c.query<Row[]>("SHOW STATUS LIKE 'Ssl_cipher'");
  const cipher = String(rows[0]?.Value ?? '');
  if (cipher) return { ...base, status: 'pass', found: 'encrypted' };
  return {
    ...base,
    status: 'warn',
    found: 'not encrypted',
    note: 'The connection is not encrypted. A caching_sha2_password account needs TLS on a first login (otherwise use --allow-public-key-retrieval on a trusted network): use --tls.',
  };
}

export type { DoctorStatus };
