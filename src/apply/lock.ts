import type { Conn } from '../db/session.js';
import { isCheckable, keyString, tupleString } from '../plan/keys.js';
import { freedTuples, keyText } from '../plan/read.js';
import type { Conflict, Plan, PlanOperation } from '../plan/types.js';
import type { Row, TableInfo, UniqueKey } from '../types.js';
import type { ApplyReason } from './types.js';
import { APPLY_MAX_LOCK_STATEMENTS } from './types.js';
import { lockProbeSql, lockRowSql } from './write.js';

interface Item {
  sort: string;
  run: (c: Conn) => Promise<void>;
}

const rowsOf = async (c: Conn, sql: string): Promise<unknown[][]> => {
  const [rows] = await c.query({ sql, rowsAsArray: true });
  return rows as unknown as unknown[][];
};

function changedIndexes(op: PlanOperation, info: TableInfo): Array<{ k: UniqueKey; tuple: string }> {
  const name = `${op.schema}.${op.table}`;
  if (!op.target) return [];
  const out: Array<{ k: UniqueKey; tuple: string }> = [];
  for (const k of info.uniqueKeys ?? []) {
    if (!isCheckable(k)) continue;
    const t = tupleString(name, k, op.target);
    if (t === null || t === (op.expect ? tupleString(name, k, op.expect) : null)) continue;
    out.push({ k, tuple: t });
  }
  return out;
}

/** Number of locking statements the plan needs. Known before any lock is taken. */
export function lockBudget(plan: Plan, infos: ReadonlyMap<string, TableInfo>): number {
  let n = 0;
  for (const op of plan.operations) {
    const info = infos.get(`${op.schema}.${op.table}`);
    if (!info) continue;
    if (op.expect) n += 1;
    n += changedIndexes(op, info).length;
  }
  return n;
}

export const overBudget = (n: number): ApplyReason[] =>
  n > APPLY_MAX_LOCK_STATEMENTS ? [{ code: 'lock-budget', message: `The plan needs ${n} locking statements; the limit is ${APPLY_MAX_LOCK_STATEMENTS}.` }] : [];

/**
 * Takes the row locks and the gap locks, and compares what is locked with the plan.
 * One `SELECT ... FOR UPDATE` per row and per unique value. Order: table, then kind, then key text, the same for every apply,
 * so two applies do not lock in opposite orders. A row is locked by a sargable key lookup; the exact comparison comes back as flags.
 * A value that is absent leaves a gap lock (REPEATABLE READ), which holds it free until the transaction ends.
 * The first statement on a table also takes its metadata lock, which blocks DDL until the end.
 */
export async function lockAndCompare(c: Conn, plan: Plan, infos: ReadonlyMap<string, TableInfo>): Promise<{ reasons: ApplyReason[]; conflicts: Conflict[] }> {
  const conflicts: Conflict[] = [];
  const freed = freedTuples(plan.operations, infos);
  const items: Item[] = [];
  const conflict = (x: Conflict) => conflicts.push(x);
  for (const op of plan.operations) {
    const name = `${op.schema}.${op.table}`;
    const info = infos.get(name) as TableInfo;
    if (op.expect) {
      items.push({
        sort: `${name}\u0000a\u0000${keyString(op.keyColumns, op.key)}`,
        run: async (conn) => {
          const rows = await rowsOf(conn, lockRowSql(op, info));
          const row = rows[0];
          if (!row) {
            conflict({ kind: 'row-missing', schema: op.schema, table: op.table, key: op.key, message: `${name} key (${keyText(op.key)}): the row no longer exists` });
            return;
          }
          const differ = info.columns.filter((x) => !x.generated).filter((_, j) => Number(row[j]) !== 1).map((x) => x.name);
          if (differ.length > 0) {
            conflict({
              kind: 'value-changed', schema: op.schema, table: op.table, key: op.key, columns: differ,
              message: `${name} key (${keyText(op.key)}): column(s) ${differ.join(', ')} differ from the state after the change`,
            });
          }
        },
      });
    }
    for (const { k, tuple } of changedIndexes(op, info)) {
      items.push({
        sort: `${name}\u0000b\u0000${tuple}`,
        run: async (conn) => {
          const rows = await rowsOf(conn, lockProbeSql(info, k.columns, op.target as Row));
          const holder = rows[0];
          if (!holder) return;
          const by = freed.get(tuple);
          if (Number(holder[0]) === 1 && by && by !== op) return;
          conflict({
            kind: 'key-taken', schema: op.schema, table: op.table, key: op.key, index: k.name,
            message: `${name} key (${keyText(op.key)}): unique index ${k.name} is held by another row`,
          });
        },
      });
    }
  }
  items.sort((a, b) => (a.sort < b.sort ? -1 : a.sort > b.sort ? 1 : 0));
  for (const item of items) await item.run(c);
  return { reasons: conflicts.map((x) => ({ code: 'conflict' as const, schema: x.schema, table: x.table, message: x.message })), conflicts };
}
