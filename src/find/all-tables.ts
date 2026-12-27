import { StatementFormatError, SchemaChangedError, TableNotVisibleError, UnsupportedEngineError, UndecodableEventError } from '../errors.js';
import type { FindResult, RefusedTable, TableInfo, Transaction } from '../types.js';

export const DEFAULT_MAX_TABLES = 50;
export const MAX_MAX_TABLES = 500;

/**
 * Errors that refuse one table of an all-tables find. This is a whitelist: any other error (memory limit, timeout,
 * privileges, a range-wide undecodable event, a new error type) ends the whole call, so nothing is skipped by accident.
 */
export function refusalOf(schema: string, table: string, err: unknown): RefusedTable | null {
  const ok =
    err instanceof TableNotVisibleError ||
    err instanceof UnsupportedEngineError ||
    err instanceof SchemaChangedError ||
    err instanceof StatementFormatError ||
    (err instanceof UndecodableEventError && err.scope === 'table');
  if (!ok) return null;
  return { schema, table, code: err.code, message: err.message, ...(err.hint ? { hint: err.hint } : {}), withheld: [] };
}

const key = (schema: string, table: string) => `${schema}.${table}`.toLowerCase();

/** Removes every transaction that touched a refused table and names it in that table's `withheld`. */
export function withholdRefused(transactions: Transaction[], refused: RefusedTable[]): Transaction[] {
  if (refused.length === 0) return transactions;
  const byKey = new Map(refused.map((r) => [key(r.schema, r.table), r]));
  return transactions.filter((t) => {
    const hits = t.changes.map((c) => byKey.get(key(c.schema, c.table))).filter((r): r is RefusedTable => r !== undefined);
    for (const r of new Set(hits)) if (!r.withheld.includes(t.id)) r.withheld.push(t.id);
    return hits.length === 0;
  });
}

const fileNo = (f: string) => Number(/\.(\d+)$/.exec(f)?.[1] ?? 0);

/** Oldest first, by log file and position. */
export const byBinlogOrder = (a: Transaction, b: Transaction): number =>
  fileNo(a.start.file) - fileNo(b.start.file) || a.start.position - b.start.position;

export function unionTables(lists: TableInfo[][]): TableInfo[] {
  const out = new Map<string, TableInfo>();
  for (const l of lists) for (const t of l) if (!out.has(key(t.schema, t.table))) out.set(key(t.schema, t.table), t);
  return [...out.values()];
}

export type { FindResult };
