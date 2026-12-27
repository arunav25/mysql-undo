import type { ResultSetHeader } from 'mysql2/promise';
import type { Conn } from '../db/session.js';
import { quoteIdent, quoteTable } from '../plan/ident.js';
import { classOf, exactPredicate, literalFor, looseEquals } from '../plan/literal.js';
import type { PlanOperation } from '../plan/types.js';
import { keyString } from '../plan/keys.js';
import type { ColumnInfo, Row, TableInfo } from '../types.js';

/** A write or read-back that did not give the exact expected result. apply turns it into ApplyFailedError after the rollback. */
export class Mismatch extends Error {
  readonly table: string;
  readonly key: string;
  constructor(message: string, table: string, key: string) {
    super(message);
    this.table = table;
    this.key = key;
  }
}

const cols = (info: TableInfo) => info.columns.filter((c) => !c.generated);
const colOf = (info: TableInfo, n: string) => info.columns.find((c) => c.name === n) as ColumnInfo;
const keyWhere = (info: TableInfo, keyColumns: string[], key: Row) => keyColumns.map((k) => looseEquals(colOf(info, k), key[k] ?? null)).join(' AND ');

/** Exact comparison with an image, as 0/1 flags in column order. A DECIMAL also compares its printed scale: a trigger that turns 1.50 into 1.5 is a change. */
function flags(info: TableInfo, image: Row): string[] {
  return cols(info).map((c, i) => {
    const v = image[c.name] ?? null;
    const scale = classOf(c) === 'decimal' && v !== null ? ` AND CAST(${quoteIdent(c.name)} AS CHAR) <=> ${literalFor(c, v)}` : '';
    return `((${exactPredicate(c, v)})${scale}) AS ${quoteIdent(`c${i}`)}`;
  });
}

const rowsOf = async (c: Conn, sql: string): Promise<unknown[][]> => {
  const [rows] = await c.query({ sql, rowsAsArray: true });
  return rows as unknown as unknown[][];
};

/** Locking read of the row a statement will change, with the exact comparison to its expected image as flags. */
export const lockRowSql = (op: PlanOperation, info: TableInfo): string =>
  `SELECT ${flags(info, op.expect as Row).join(', ')} FROM ${quoteTable(info.schema, info.table)} WHERE ${keyWhere(info, op.keyColumns, op.key)} FOR UPDATE`;

/** Locking read of the rows that hold a unique value the statement will write. The flag says whether the holder's index columns equal it byte for byte. */
export const lockProbeSql = (info: TableInfo, indexColumns: string[], row: Row): string =>
  `SELECT (${indexColumns.map((n) => exactPredicate(colOf(info, n), row[n] ?? null)).join(' AND ')}) AS e FROM ${quoteTable(info.schema, info.table)} WHERE ${indexColumns.map((n) => looseEquals(colOf(info, n), row[n] ?? null)).join(' AND ')} FOR UPDATE`;

/** The statement for one operation, from the operation's data only. The WHERE holds the key and the whole expected image. */
export function statementFor(op: PlanOperation, info: TableInfo): string {
  const t = quoteTable(info.schema, info.table);
  const c = cols(info);
  const lit = (col: ColumnInfo, row: Row) => literalFor(col, row[col.name] ?? null);
  const where = () => [keyWhere(info, op.keyColumns, op.key), ...c.map((col) => exactPredicate(col, (op.expect as Row)[col.name] ?? null))].join(' AND ');
  if (op.kind === 'insert') {
    const row = op.target as Row;
    return `INSERT INTO ${t} (${c.map((x) => quoteIdent(x.name)).join(', ')}) VALUES (${c.map((x) => lit(x, row)).join(', ')})`;
  }
  if (op.kind === 'delete') return `DELETE FROM ${t} WHERE ${where()}`;
  const row = op.target as Row;
  return `UPDATE ${t} SET ${c.map((x) => `${quoteIdent(x.name)} = ${lit(x, row)}`).join(', ')} WHERE ${where()}`;
}

/**
 * Rows the statement matched. For UPDATE this is the "Rows matched" figure the server reports, and it must equal affectedRows
 * (the connection asks for found rows), so a row that was matched but left unchanged still counts. A missing figure fails closed: null.
 */
export function matchedRows(kind: PlanOperation['kind'], header: Pick<ResultSetHeader, 'affectedRows' | 'info'>): number | null {
  if (kind !== 'update') return header.affectedRows;
  const m = /Rows matched:\s*(\d+)/i.exec(String(header.info ?? ''));
  if (!m) return null;
  const matched = Number(m[1]);
  return matched === header.affectedRows ? matched : null;
}

export async function runStatement(c: Conn, op: PlanOperation, info: TableInfo): Promise<number | null> {
  const [res] = await c.query<ResultSetHeader>(statementFor(op, info));
  return matchedRows(op.kind, res);
}

const display = (key: Row) => JSON.stringify(Object.fromEntries(Object.entries(key).map(([k, v]) => [k, Buffer.isBuffer(v) ? `0x${v.toString('hex')}` : typeof v === 'string' && v.length > 64 ? `${v.slice(0, 64)}...` : v])));

/**
 * Reads every written row back inside the transaction and compares it with the plan's image, and checks deleted keys are gone.
 * This is what sees a trigger or a conversion that changed a restored value.
 */
export async function readBack(c: Conn, ops: readonly PlanOperation[], infos: ReadonlyMap<string, TableInfo>): Promise<void> {
  const taken = new Set<string>();
  for (const op of ops) if (op.target) taken.add(`${op.schema}.${op.table}:${keyString(op.keyColumns, op.target)}`);
  for (const op of ops) {
    const info = infos.get(`${op.schema}.${op.table}`) as TableInfo;
    const name = `${op.schema}.${op.table}`;
    if (op.target) {
      const key = Object.fromEntries(op.keyColumns.map((k) => [k, (op.target as Row)[k] ?? null])) as Row;
      const rows = await rowsOf(c, `SELECT ${flags(info, op.target).join(', ')} FROM ${quoteTable(info.schema, info.table)} WHERE ${keyWhere(info, op.keyColumns, key)}`);
      if (rows.length !== 1) throw new Mismatch(`After writing, ${name} key ${display(key)} has ${rows.length} rows, expected 1.`, name, display(key));
      const differ = cols(info).filter((_, i) => Number(rows[0]?.[i]) !== 1).map((x) => x.name);
      if (differ.length > 0) {
        throw new Mismatch(`After writing, ${name} key ${display(key)} differs in column(s) ${differ.join(', ')}: a trigger or a conversion changed the restored value.`, name, display(key));
      }
    } else if (!taken.has(`${name}:${keyString(op.keyColumns, op.key)}`)) {
      const rows = await rowsOf(c, `SELECT 1 FROM ${quoteTable(info.schema, info.table)} WHERE ${keyWhere(info, op.keyColumns, op.key)}`);
      if (rows.length !== 0) throw new Mismatch(`After deleting, ${name} key ${display(op.key)} still exists: a trigger put it back.`, name, display(op.key));
    }
  }
}
