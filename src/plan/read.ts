import type { Conn } from '../db/session.js';
import type { ColumnInfo, Row, TableInfo, UniqueKey } from '../types.js';
import { isCheckable, tupleString } from './keys.js';
import { display, exactPredicate, looseEquals } from './literal.js';
import { quoteIdent, quoteTable } from './ident.js';
import type { Conflict, PlanOperation } from './types.js';

const BATCH = 50;

const chunks = <T>(list: T[], n: number): T[][] => {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
  return out;
};

export const keyText = (key: Row) =>
  Object.entries(key)
    .map(([k, v]) => `${k}=${display(v)}`)
    .join(', ');

async function run(c: Conn, sql: string): Promise<unknown[][]> {
  const [rows] = await c.query({ sql, rowsAsArray: true });
  return rows as unknown as unknown[][];
}

/** Unique-index tuples that some operation frees, by the operation that frees them. */
export function freedTuples(ops: readonly PlanOperation[], infos: ReadonlyMap<string, TableInfo>): Map<string, PlanOperation> {
  const freed = new Map<string, PlanOperation>();
  for (const op of ops) {
    const info = infos.get(`${op.schema}.${op.table}`) as TableInfo;
    for (const k of info.uniqueKeys ?? []) {
      if (!isCheckable(k) || !op.expect) continue;
      const e = tupleString(`${op.schema}.${op.table}`, k, op.expect);
      const t = op.target ? tupleString(`${op.schema}.${op.table}`, k, op.target) : null;
      if (e !== null && e !== t) freed.set(e, op);
    }
  }
  return freed;
}

/**
 * Compares the live table with the plan. Only SELECT. The comparison runs in the server, byte-exact for text and binary,
 * so no value goes through a JavaScript number or date.
 *  - delete/update: the row must exist and equal its after-image.
 *  - insert/update: every unique value the statement writes must be free, or held by a row this plan frees first.
 */
export async function findConflicts(c: Conn, ops: readonly PlanOperation[], infos: ReadonlyMap<string, TableInfo>): Promise<Conflict[]> {
  const conflicts: Conflict[] = [];
  const byTable = new Map<string, PlanOperation[]>();
  for (const op of ops) byTable.set(`${op.schema}.${op.table}`, [...(byTable.get(`${op.schema}.${op.table}`) ?? []), op]);

  const freed = freedTuples(ops, infos);
  const failed = new Set<PlanOperation>();

  for (const [name, list] of byTable) {
    const info = infos.get(name) as TableInfo;
    const cols = info.columns.filter((x) => !x.generated);
    const colOf = (n: string) => info.columns.find((x) => x.name === n) as ColumnInfo;
    const table = quoteTable(info.schema, info.table);

    const existing = list.filter((o) => o.expect);
    for (const batch of chunks(existing, BATCH)) {
      const sql = batch
        .map((op, i) => {
          const flags = cols.map((col, j) => `(${exactPredicate(col, (op.expect as Row)[col.name] ?? null)}) AS ${quoteIdent(`c${j}`)}`);
          const where = op.keyColumns.map((k) => exactPredicate(colOf(k), op.key[k] ?? null));
          return `SELECT ${i} AS i, ${flags.join(', ')} FROM ${table} WHERE ${where.join(' AND ')}`;
        })
        .join('\nUNION ALL\n');
      const seen = new Map<number, unknown[]>();
      for (const r of await run(c, sql)) seen.set(Number(r[0]), r);
      batch.forEach((op, i) => {
        const row = seen.get(i);
        failed.add(op);
        if (!row) {
          conflicts.push({ kind: 'row-missing', schema: info.schema, table: info.table, key: op.key, message: `${name} key (${keyText(op.key)}): the row no longer exists` });
          return;
        }
        const differ = cols.filter((_, j) => Number(row[j + 1]) !== 1).map((x) => x.name);
        if (differ.length > 0) {
          conflicts.push({
            kind: 'value-changed', schema: info.schema, table: info.table, key: op.key, columns: differ,
            message: `${name} key (${keyText(op.key)}): column(s) ${differ.join(', ')} differ from the state after the change`,
          });
        } else {
          failed.delete(op);
        }
      });
    }

    // Unique values the statements write.
    const probes: Array<{ op: PlanOperation; k: UniqueKey; tuple: string; row: Row }> = [];
    for (const op of list) {
      if (!op.target) continue;
      for (const k of info.uniqueKeys ?? []) {
        if (!isCheckable(k)) continue;
        const t = tupleString(name, k, op.target);
        if (t === null || t === (op.expect ? tupleString(name, k, op.expect) : null)) continue;
        probes.push({ op, k, tuple: t, row: op.target });
      }
    }
    for (const batch of chunks(probes, BATCH)) {
      const sql = batch
        .map((p, i) => {
          const exact = p.k.columns.map((n) => exactPredicate(colOf(n), p.row[n] ?? null)).join(' AND ');
          const loose = p.k.columns.map((n) => looseEquals(colOf(n), p.row[n] ?? null)).join(' AND ');
          return `SELECT ${i} AS i, (${exact}) AS e FROM ${table} WHERE ${loose}`;
        })
        .join('\nUNION ALL\n');
      const seen = new Map<number, unknown[]>();
      for (const r of await run(c, sql)) seen.set(Number(r[0]), r);
      batch.forEach((p, i) => {
        const holder = seen.get(i);
        if (!holder) return;
        const freedBy = freed.get(p.tuple);
        if (Number(holder[1]) === 1 && freedBy && freedBy !== p.op) return;
        conflicts.push({
          kind: 'key-taken', schema: info.schema, table: info.table, key: p.op.key, index: p.k.name,
          message: `${name} key (${keyText(p.op.key)}): unique index ${p.k.name} is held by another row`,
        });
      });
    }
  }
  return conflicts;
}
