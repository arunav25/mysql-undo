import { createHash } from 'node:crypto';
import { PlanFileError } from '../errors.js';
import type { CellValue, Row } from '../types.js';
import { writePrivateFile } from './private-file.js';
import { finishPlan } from './plan.js';
import type { Conflict, ParsedPlan, Plan, PlanOperation, PlanSource, PlanStats, PlanWarning, Refusal } from './types.js';

export const PLAN_FORMAT_VERSION = 3;
const DEFAULT_MAX_BYTES = 64 * 1024 * 1024;

/**
 * Cells are never arrays, so an array marks a value JSON cannot hold: ["b", hex] for binary, ["z"] for -0.
 * Numbers, strings and null are written as they are. BIGINT and DECIMAL are already strings.
 */
type EncCell = null | string | number | ['b', string] | ['z'];
const encCell = (v: CellValue): EncCell => (Buffer.isBuffer(v) ? ['b', v.toString('hex')] : Object.is(v, -0) ? ['z'] : v);
const encRow = (r: Row | null) => (r === null ? null : Object.fromEntries(Object.entries(r).map(([k, v]) => [k, encCell(v)])));

const bad = (why: string): never => {
  throw new PlanFileError('malformed', `plan file is malformed: ${why}`);
};

function decCell(v: unknown): CellValue {
  if (v === null || typeof v === 'string') return v;
  if (typeof v === 'number') return Number.isFinite(v) ? v : bad('non-finite number');
  if (Array.isArray(v) && v[0] === 'z' && v.length === 1) return -0;
  if (Array.isArray(v) && v[0] === 'b' && v.length === 2 && typeof v[1] === 'string' && /^([0-9a-f]{2})*$/.test(v[1])) return Buffer.from(v[1], 'hex');
  return bad('a cell has an unknown form');
}
function decRow(v: unknown): Row | null {
  if (v === null) return null;
  if (typeof v !== 'object' || Array.isArray(v)) return bad('a row is not an object');
  const out: Row = {};
  for (const [k, x] of Object.entries(v as object)) Object.defineProperty(out, k, { value: decCell(x), enumerable: true, writable: true, configurable: true });
  return out;
}

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown, what: string): string => (typeof v === 'string' ? v : bad(`${what} is not a string`));
const strs = (v: unknown, what: string): string[] => (Array.isArray(v) && v.every((x) => typeof x === 'string') ? (v as string[]) : bad(`${what} is not a list of strings`));
const num = (v: unknown, what: string): number => (typeof v === 'number' && Number.isFinite(v) ? v : bad(`${what} is not a number`));
const obj = (v: unknown, what: string): Record<string, unknown> => (isObj(v) ? v : bad(`${what} is not an object`));
const list = (v: unknown, what: string): unknown[] => (Array.isArray(v) ? v : bad(`${what} is not a list`));
const pos = (v: unknown, what: string) => {
  const o = obj(v, what);
  return { file: str(o.file, `${what}.file`), position: num(o.position, `${what}.position`) };
};

/** Body of the plan file with values encoded. Also the text the checksum covers. */
function encodeBody(plan: Plan) {
  return {
    sql: plan.sql,
    applicable: plan.applicable,
    operations: plan.operations.map((o) => ({ ...o, key: encRow(o.key), target: encRow(o.target), expect: encRow(o.expect) })),
    conflicts: plan.conflicts.map((c) => ({ ...c, key: encRow(c.key) })),
    refusals: plan.refusals,
    warnings: plan.warnings,
    stats: plan.stats,
    source: plan.source,
  };
}

const checksum = (bodyText: string) => `sha256:${createHash('sha256').update(bodyText).digest('hex')}`;

/**
 * JSON text of the plan. The file holds row data: write it with writePlanFile (mode 0600).
 * The checksum finds accidental edits. It is not authentication: whoever can edit the file can fix the checksum.
 */
export function serializePlan(plan: Plan): string {
  const body = JSON.stringify(encodeBody(plan));
  return `${JSON.stringify({ formatVersion: PLAN_FORMAT_VERSION, checksum: checksum(body), plan: JSON.parse(body) as unknown })}\n`;
}

/** Reads a plan file. Throws PlanFileError for a wrong version, a bad checksum or a wrong shape. `sql` is for reading, never for running. */
export function parsePlan(text: string, opts: { maxBytes?: number } = {}): ParsedPlan {
  if (Buffer.byteLength(text) > (opts.maxBytes ?? DEFAULT_MAX_BYTES)) throw new PlanFileError('too-large', 'plan file is too large');
  let env: unknown;
  try {
    env = JSON.parse(text);
  } catch {
    return bad('not JSON, or cut short');
  }
  const e = obj(env, 'file');
  if (e.formatVersion !== PLAN_FORMAT_VERSION) {
    throw new PlanFileError('version', `plan file version ${String(e.formatVersion)} is not supported by this release (supports ${PLAN_FORMAT_VERSION})`);
  }
  if (Object.keys(e).some((k) => !['formatVersion', 'checksum', 'plan'].includes(k))) bad('unknown field');
  if (e.checksum !== checksum(JSON.stringify(e.plan))) {
    throw new PlanFileError('checksum', 'plan file checksum does not match (edited or damaged). The checksum detects accidents, not tampering.');
  }
  const b = obj(e.plan, 'plan');
  const ops: PlanOperation[] = list(b.operations, 'operations').map((x, i) => {
    const o = obj(x, 'operation');
    const kind = o.kind;
    if (kind !== 'delete' && kind !== 'insert' && kind !== 'update') bad('operation kind');
    const target = decRow(o.target);
    const expect = decRow(o.expect);
    if ((kind !== 'delete' && !target) || (kind !== 'insert' && !expect)) bad('operation has no image');
    return {
      seq: num(o.seq, 'seq') === i ? i : bad('operations are out of order'),
      kind: kind as PlanOperation['kind'],
      schema: str(o.schema, 'schema'),
      table: str(o.table, 'table'),
      key: decRow(o.key) ?? bad('key'),
      keyColumns: strs(o.keyColumns, 'keyColumns'),
      target,
      expect,
      transactions: strs(o.transactions, 'transactions'),
    };
  });
  const conflicts: Conflict[] = list(b.conflicts, 'conflicts').map((x) => {
    const c = obj(x, 'conflict');
    if (c.kind !== 'value-changed' && c.kind !== 'row-missing' && c.kind !== 'key-taken') bad('conflict kind');
    return {
      kind: c.kind as Conflict['kind'],
      schema: str(c.schema, 'schema'),
      table: str(c.table, 'table'),
      key: decRow(c.key) ?? bad('key'),
      ...(c.columns !== undefined ? { columns: strs(c.columns, 'columns') } : {}),
      ...(c.index !== undefined ? { index: str(c.index, 'index') } : {}),
      message: str(c.message, 'message'),
    };
  });
  const refusals: Refusal[] = list(b.refusals, 'refusals').map((x) => {
    const r = obj(x, 'refusal');
    return {
      code: str(r.code, 'code') as Refusal['code'],
      schema: str(r.schema, 'schema'),
      table: str(r.table, 'table'),
      reason: str(r.reason, 'reason'),
      ...(r.columns !== undefined ? { columns: strs(r.columns, 'columns') } : {}),
    };
  });
  const warnings: PlanWarning[] = list(b.warnings, 'warnings').map((x) => {
    const w = obj(x, 'warning');
    return {
      code: str(w.code, 'code') as PlanWarning['code'],
      message: str(w.message, 'message'),
      ...(w.schema !== undefined ? { schema: str(w.schema, 'schema') } : {}),
      ...(w.table !== undefined ? { table: str(w.table, 'table') } : {}),
      ...(w.names !== undefined ? { names: strs(w.names, 'names') } : {}),
    };
  });
  const st = obj(b.stats, 'stats');
  const rows = obj(st.rows, 'stats.rows');
  const sk = obj(st.skipped, 'stats.skipped');
  const stats: PlanStats = {
    transactions: num(st.transactions, 'transactions'),
    rows: { insert: num(rows.insert, 'insert'), update: num(rows.update, 'update'), delete: num(rows.delete, 'delete') },
    skipped: { unchanged: num(sk.unchanged, 'unchanged'), insertedThenDeleted: num(sk.insertedThenDeleted, 'insertedThenDeleted') },
  };
  const so = obj(b.source, 'source');
  const win = obj(so.findWindow, 'findWindow');
  const source: PlanSource = {
    serverVersion: str(so.serverVersion, 'serverVersion'),
    serverId: num(so.serverId, 'serverId'),
    serverUuid: str(so.serverUuid, 'serverUuid'),
    findWindow: { start: pos(win.start, 'start'), end: pos(win.end, 'end') },
    scannedUntil: so.scannedUntil === null ? null : pos(so.scannedUntil, 'scannedUntil'),
    transactionIds: strs(so.transactionIds, 'transactionIds'),
    tables: list(so.tables, 'tables').map((x) => {
      const t = obj(x, 'table');
      return {
        schema: str(t.schema, 'schema'),
        table: str(t.table, 'table'),
        fingerprint: t.fingerprint === null ? null : str(t.fingerprint, 'fingerprint'),
        keyColumns: t.keyColumns === null ? null : strs(t.keyColumns, 'keyColumns'),
      };
    }),
    plannedAt: str(so.plannedAt, 'plannedAt'),
  };
  if (typeof b.applicable !== 'boolean') bad('applicable');
  return finishPlan({
    formatVersion: 3,
    sql: str(b.sql, 'sql'),
    applicable: b.applicable as boolean,
    operations: ops,
    conflicts,
    refusals,
    warnings,
    stats,
    source,
  });
}

/**
 * Writes the plan file with mode 0600, because it holds row data. Never overwrites: an existing path, also a symlink, is an error.
 * Text is built before the file is created, so a failure leaves no half file that this call made.
 */
export async function writePlanFile(path: string, plan: Plan): Promise<void> {
  await writePrivateFile(path, serializePlan(plan));
}
