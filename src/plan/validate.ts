import type { ApplyReason } from '../apply/types.js';
import { isSafeIdent } from './ident.js';
import type { Plan } from './types.js';

const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));

/**
 * Cross-field rules that the file shape check cannot see. A plan is never trusted: every rule here also holds for a hand-edited file
 * with a recomputed checksum. The live table is checked later against the same plan.
 */
export function checkPlanConsistency(plan: Plan): ApplyReason[] {
  const out: ApplyReason[] = [];
  const bad = (message: string, schema?: string, table?: string) => out.push({ code: 'invalid-plan', message, ...(schema !== undefined ? { schema } : {}), ...(table !== undefined ? { table } : {}) });
  const tables = new Map(plan.source.tables.map((t) => [`${t.schema}.${t.table}`, t]));
  const columnsOf = new Map<string, string[]>();
  for (const op of plan.operations) {
    const name = `${op.schema}.${op.table}`;
    const t = tables.get(name);
    if (!t) {
      bad(`operation ${op.seq} names a table (${name}) that the plan does not list`, op.schema, op.table);
      continue;
    }
    if (!isSafeIdent(op.schema) || !isSafeIdent(op.table)) bad(`operation ${op.seq}: unsafe table name`, op.schema, op.table);
    if (!t.keyColumns || t.keyColumns.length === 0) {
      bad(`${name} has no key in the plan`, op.schema, op.table);
      continue;
    }
    if (!sameSet(op.keyColumns, t.keyColumns)) bad(`operation ${op.seq}: key columns differ from the plan's key of ${name}`, op.schema, op.table);
    const keyNames = Object.keys(op.key);
    if (!sameSet(keyNames, op.keyColumns)) bad(`operation ${op.seq}: key does not hold exactly the key columns`, op.schema, op.table);
    const target = op.target ? Object.keys(op.target) : null;
    const expect = op.expect ? Object.keys(op.expect) : null;
    if (op.kind === 'insert' && (!target || op.expect)) bad(`operation ${op.seq}: an insert needs a target and no expect`, op.schema, op.table);
    if (op.kind === 'delete' && (!expect || op.target)) bad(`operation ${op.seq}: a delete needs an expect and no target`, op.schema, op.table);
    if (op.kind === 'update' && (!expect || !target)) bad(`operation ${op.seq}: an update needs a target and an expect`, op.schema, op.table);
    if (target && expect && !sameSet(target, expect)) bad(`operation ${op.seq}: target and expect hold different columns`, op.schema, op.table);
    const cols = target ?? expect;
    if (cols) {
      if (!op.keyColumns.every((k) => cols.includes(k))) bad(`operation ${op.seq}: an image lacks a key column`, op.schema, op.table);
      const first = columnsOf.get(name);
      if (!first) columnsOf.set(name, cols);
      else if (!sameSet(first, cols)) bad(`operation ${op.seq}: columns differ from the other operations on ${name}`, op.schema, op.table);
    }
    // For an update or delete, the key is the key of the current row, which is the expect image.
    if (op.expect && op.keyColumns.every((k) => k in (op.expect ?? {}))) {
      for (const k of op.keyColumns) {
        const a = op.key[k];
        const b = op.expect[k];
        const same = a === b || (Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.equals(b));
        if (!same) bad(`operation ${op.seq}: key differs from the expected row`, op.schema, op.table);
      }
    }
  }
  return out;
}
