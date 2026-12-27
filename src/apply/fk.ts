import type { RowDataPacket } from 'mysql2/promise';
import type { Conn } from '../db/session.js';
import { cellsEqual } from '../plan/literal.js';
import type { Plan } from '../plan/types.js';
import type { ApplyReason } from './types.js';

const CASCADING = new Set(['CASCADE', 'SET NULL', 'SET DEFAULT']);

/**
 * A cascade changes child rows that neither the plan nor the read-back can see, so apply refuses when a plan statement would start one:
 * deleting a parent row, or changing a referenced column of one, through a CASCADE, SET NULL or SET DEFAULT key.
 * A key whose rule is RESTRICT or NO ACTION is left alone: it makes the statement fail, and everything rolls back.
 * Child tables that the user cannot see in information_schema cannot be found. This is documented.
 */
export async function cascadeReasons(check: Conn, plan: Plan, tables: ReadonlyArray<{ schema: string; table: string }>): Promise<ApplyReason[]> {
  const out: ApplyReason[] = [];
  for (const t of tables) {
    const name = `${t.schema}.${t.table}`;
    const ops = plan.operations.filter((o) => o.schema === t.schema && o.table === t.table && o.kind !== 'insert');
    if (ops.length === 0) continue;
    let rows: RowDataPacket[];
    try {
      [rows] = await check.query<RowDataPacket[]>(
        `SELECT rc.CONSTRAINT_SCHEMA AS cs, rc.CONSTRAINT_NAME AS cn, rc.DELETE_RULE AS dr, rc.UPDATE_RULE AS ur, kcu.REFERENCED_COLUMN_NAME AS rcol
           FROM information_schema.REFERENTIAL_CONSTRAINTS rc
           JOIN information_schema.KEY_COLUMN_USAGE kcu
             ON kcu.CONSTRAINT_SCHEMA = rc.CONSTRAINT_SCHEMA AND kcu.CONSTRAINT_NAME = rc.CONSTRAINT_NAME AND kcu.TABLE_NAME = rc.TABLE_NAME
          WHERE rc.UNIQUE_CONSTRAINT_SCHEMA = ? AND rc.REFERENCED_TABLE_NAME = ?`,
        [t.schema, t.table],
      );
    } catch {
      out.push({ code: 'fk-metadata-unreadable', schema: t.schema, table: t.table, message: `Could not read the foreign keys of ${name}; refusing.` });
      continue;
    }
    const edges = new Map<string, { dr: string; ur: string; cols: string[] }>();
    for (const r of rows) {
      const k = `${String(r.cs)}.${String(r.cn)}`;
      const e = edges.get(k) ?? { dr: String(r.dr), ur: String(r.ur), cols: [] };
      if (r.rcol !== null) e.cols.push(String(r.rcol));
      edges.set(k, e);
    }
    for (const [fk, e] of edges) {
      const deletes = CASCADING.has(e.dr.toUpperCase()) && ops.some((o) => o.kind === 'delete');
      const rekeys =
        CASCADING.has(e.ur.toUpperCase()) &&
        ops.some((o) => o.kind === 'update' && e.cols.some((c) => !cellsEqual(o.target?.[c] ?? null, o.expect?.[c] ?? null)));
      if (deletes || rekeys) {
        out.push({
          code: 'cascading-fk', schema: t.schema, table: t.table,
          message: `Deleting or re-keying rows of ${name} would cascade through ${fk} into child rows that the plan cannot restore or check.`,
        });
      }
    }
  }
  return out;
}
