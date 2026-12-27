import { inspect } from 'node:util';
import type { Conn } from '../db/session.js';
import { readPosition, readServerClockMs, readTable } from '../db/settings.js';
import { ArgumentError, TableNotVisibleError } from '../errors.js';
import { MemoryMeter } from '../memory.js';
import type { BinlogPosition, FindResult, TableInfo } from '../types.js';
import { isSafeIdent } from './ident.js';
import { chooseKey, isCheckable } from './keys.js';
import { classOf, literalFor, ValueError } from './literal.js';
import { orderOps } from './order.js';
import { findConflicts } from './read.js';
import { renderOperation, renderSql, PLAN_SQL_MODE } from './render.js';
import { reverseChanges } from './reverse.js';
import { jsonSkipMessage, jsonSkippedByServer } from '../json/noop.js';
import { scanDdl, type DdlEvidence } from './scan.js';
import type { Conflict, Plan, PlanOperation, PlanWarning, Refusal } from './types.js';

export interface PlanHooks {
  /** Replaces the DDL evidence for a table. For tests. */
  planScan?: (table: { schema: string; table: string }) => Promise<DdlEvidence | undefined>;
}

const TX_ID = /^[\w.-]+:\d+-\d+$/;
const NO_STATEMENTS = new Set<Refusal['code']>([
  'schema-changed', 'schema-unproven', 'unsupported-input', 'unsupported-value', 'unsupported-identifier', 'non-transactional-table',
]);
const tname = (schema: string, table: string) => `${schema}.${table}`;
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Throws ArgumentError for input that is not a FindResult at all. Anything subtler becomes a refusal. */
export function checkFindResult(changes: unknown): asserts changes is FindResult {
  if (!isObject(changes)) throw new ArgumentError('changes is not a FindResult: not an object');
  const c = changes as Partial<FindResult>;
  if (!Array.isArray(c.transactions)) throw new ArgumentError('changes is not a FindResult: transactions is not an array');
  if (!Array.isArray(c.tables)) throw new ArgumentError('changes is not a FindResult: tables is not an array');
  if (!isObject(c.window) || !isObject(c.window.end) || typeof c.window.end.file !== 'string' || typeof c.window.end.position !== 'number') {
    throw new ArgumentError('changes is not a FindResult: window.end is missing');
  }
  if (c.transactions.length === 0) throw new ArgumentError('nothing to plan', 'Select at least one transaction');
  for (const t of c.transactions) {
    if (!isObject(t) || typeof t.id !== 'string' || !TX_ID.test(t.id) || !Array.isArray(t.changes)) {
      throw new ArgumentError('changes is not a FindResult: a transaction is malformed');
    }
    for (const ch of t.changes) {
      if (!c.tables.some((x) => x.schema === ch.schema && x.table === ch.table)) {
        throw new ArgumentError(`changes is not a FindResult: no table definition for ${tname(String(ch.schema), String(ch.table))}`);
      }
    }
  }
}

export interface BuildContext {
  c: Conn;
  meter: MemoryMeter;
  hooks: PlanHooks;
  signal: AbortSignal;
}

/** Everything plan() does on its read-only session. */
export async function buildPlan(ctx: BuildContext, changes: FindResult): Promise<Plan> {
  const { c, meter } = ctx;
  const refusals: Refusal[] = [];
  const warnings: PlanWarning[] = [];
  const refuse = (code: Refusal['code'], t: { schema: string; table: string }, reason: string, columns?: string[]) =>
    refusals.push({ code, schema: t.schema, table: t.table, reason, ...(columns ? { columns } : {}) });

  await c.query(`SET SESSION sql_mode = '${PLAN_SQL_MODE}'`);
  await c.query('START TRANSACTION READ ONLY, WITH CONSISTENT SNAPSHOT');

  const selected = changes.transactions;
  const touched = new Map<string, { schema: string; table: string }>();
  for (const t of selected) for (const ch of t.changes) touched.set(tname(ch.schema, ch.table), { schema: ch.schema, table: ch.table });

  // 1. Each table as it is now, against the definition find() saw.
  const infos = new Map<string, TableInfo>();
  const current = new Map<string, Awaited<ReturnType<typeof readTable>>>();
  for (const [name, t] of touched) {
    const seen = changes.tables.find((x) => x.schema === t.schema && x.table === t.table) as TableInfo;
    let now: Awaited<ReturnType<typeof readTable>>;
    try {
      now = await readTable(c, t.schema, t.table);
    } catch (err) {
      if (!(err instanceof TableNotVisibleError)) throw err;
      refuse('schema-changed', t, `${name} no longer exists, or is not visible to this user. No SQL is produced.`);
      continue;
    }
    current.set(name, now);
    const idents = [t.schema, t.table, ...now.info.columns.map((x) => x.name)];
    if (!idents.every(isSafeIdent)) {
      refuse('unsupported-identifier', t, `${name}: a name holds a control character or invalid text; it cannot be written safely.`);
    } else if (now.info.engine.toLowerCase() !== 'innodb') {
      refuse('non-transactional-table', t, `${name} uses ${now.info.engine || 'an unknown engine'}; only InnoDB is supported.`);
    } else if (!seen.fingerprint || !seen.uniqueKeys) {
      refuse('unsupported-input', t, `${name}: the find result has no schema fingerprint; run find() again with this version.`);
    } else if (seen.fingerprint !== now.info.fingerprint) {
      refuse('schema-changed', t, `${name} definition differs from the one find() saw (a DDL change). No SQL is produced.`);
    } else {
      infos.set(name, now.info);
    }
  }

  // 2. Values must be writable exactly. Unproven columns are previewed only.
  const unproven = new Map<string, Map<string, string>>();
  for (const tx of selected) {
    for (const u of tx.unproven ?? []) {
      const m = unproven.get(tname(u.schema, u.table)) ?? new Map<string, string>();
      m.set(u.column, u.reason);
      unproven.set(tname(u.schema, u.table), m);
    }
  }
  const badValues = new Map<string, Set<string>>();
  for (const tx of selected) {
    for (const ch of tx.changes) {
      const name = tname(ch.schema, ch.table);
      const info = infos.get(name);
      if (!info) continue;
      for (const row of [ch.before, ch.after]) {
        if (row === null) continue;
        const names = Object.keys(row);
        const cols = info.columns;
        const mismatch = names.length !== cols.length || !cols.every((x) => Object.hasOwn(row, x.name));
        if (mismatch) badValues.set(name, (badValues.get(name) ?? new Set()).add('(column set)'));
        for (const col of cols) {
          if (col.generated || unproven.get(name)?.has(col.name)) continue;
          try {
            if (classOf(col) !== 'unsupported' || row[col.name] === null) literalFor(col, row[col.name] ?? null);
            else throw new ValueError(`${col.name}: type ${col.dataType} is not supported`);
          } catch (err) {
            if (!(err instanceof ValueError)) throw err;
            badValues.set(name, (badValues.get(name) ?? new Set()).add(col.name));
          }
        }
      }
    }
  }
  for (const [name, cols] of badValues) {
    const t = touched.get(name) as { schema: string; table: string };
    refuse('unsupported-value', t, `${name}: value(s) in ${[...cols].join(', ')} cannot be written exactly (hand-edited or JSON round-tripped result?).`, [...cols]);
    infos.delete(name);
  }

  // 3. Net effect, keys, order.
  const usable = new Map([...infos].filter(([n]) => !refusals.some((r) => tname(r.schema, r.table) === n)));
  const rev = reverseChanges(selected, usable);
  for (const [name, why] of rev.inconsistent) {
    refuse('unsupported-input', touched.get(name) as { schema: string; table: string }, `${name}: the changes do not fit its key (${why}).`);
  }
  const previewOnly = new Set<string>();
  const needsWrite = new Set(rev.ops.filter((o) => o.target).map((o) => tname(o.schema, o.table)));
  for (const [name, info] of usable) {
    const t = touched.get(name) as { schema: string; table: string };
    if (rev.inconsistent.has(name)) continue;
    if (!chooseKey(info)) {
      previewOnly.add(name);
      refuse('no-usable-key', t, `${name} has no primary or unique NOT NULL key; preview only. A nullable unique index does not count.`);
    }
    const bad = (info.uniqueKeys ?? []).filter((k) => !isCheckable(k));
    if (needsWrite.has(name) && bad.length > 0) {
      previewOnly.add(name);
      refuse('unprovable-unique-index', t, `${name} index ${bad.map((k) => k.name).join(', ')} is a prefix or functional unique index; a collision cannot be ruled out.`);
    }
    const um = unproven.get(name);
    if (um) {
      previewOnly.add(name);
      refuse('unproven-column', t, `${name}.${[...um.keys()].join(', ')}: ${[...new Set(um.values())].join('; ')}. Preview only.`, [...um.keys()]);
    }
  }
  const keyed = rev.ops.filter((o) => o.keyColumns.length > 0 && !previewOnly.has(tname(o.schema, o.table)));
  let ordered = orderOps(keyed, usable);
  if (!ordered) {
    for (const n of new Set(keyed.map((o) => tname(o.schema, o.table)))) {
      refuse('unorderable-key-change', touched.get(n) as { schema: string; table: string }, `${n}: rows exchange unique values; no statement order works without a temporary value.`);
    }
    ordered = [...keyed].sort((a, b) => b.lastIdx - a.lastIdx);
  }
  const previewOps = rev.ops.filter((o) => !ordered.includes(o) && !keyed.includes(o));
  previewOps.sort((a, b) => b.lastIdx - a.lastIdx);
  const operations: PlanOperation[] = [...ordered, ...previewOps].map((o, seq) => ({
    seq, kind: o.kind, schema: o.schema, table: o.table, key: o.key, keyColumns: o.keyColumns, target: o.target, expect: o.expect, transactions: o.transactions,
  }));
  meter.add(operations.length * 256, 'plan:operations');
  for (const op of operations) {
    if (op.kind !== 'update' || !op.target || !op.expect) continue;
    const info = usable.get(tname(op.schema, op.table));
    const skipped = info ? jsonSkippedByServer(info.columns, op.expect, op.target) : [];
    if (skipped.length > 0) refuse('unsupported-value', op, jsonSkipMessage(tname(op.schema, op.table), skipped), skipped);
  }

  // 4. Current rows: conflicts.
  let conflicts: Conflict[] = [];
  const checkable = operations.filter((o) => o.keyColumns.length > 0 && !previewOnly.has(tname(o.schema, o.table)));
  if (checkable.length > 0 && !refusals.some((r) => NO_STATEMENTS.has(r.code) || r.code === 'unorderable-key-change')) {
    conflicts = await findConflicts(c, checkable, usable);
  }

  // 5. Side effects, as they are now.
  for (const [name, now] of current) {
    const t = touched.get(name) as { schema: string; table: string };
    if (now.triggers.length > 0) {
      warnings.push({
        code: 'trigger', ...t, names: now.triggers,
        message: `${name} has triggers (${now.triggers.join(', ')}). Their changes may be missing from the binlog, and the undo can fire them again.`,
      });
    }
    if (now.cascades.length > 0) {
      warnings.push({
        code: 'cascading-fk', ...t, names: now.cascades,
        message: `${name} is the parent of foreign key(s) ${now.cascades.join(', ')} with CASCADE, SET NULL or SET DEFAULT. Child-row changes may be missing from the binlog, and the undo can cascade again.`,
      });
    }
  }
  for (const tx of selected) {
    const total = tx.counts.reduce((n, x) => n + x.insert + x.update + x.delete, 0);
    if (tx.changes.length < total) {
      warnings.push({
        code: 'partial-transaction',
        message: `Transaction ${tx.id} changed ${total} row(s), but the plan covers ${tx.changes.length}. Undoing part of a transaction can leave related rows inconsistent.`,
      });
    }
  }
  if (!changes.complete) warnings.push({ code: 'window-incomplete', message: 'The find() window starts before the oldest retained log; older changes may exist.' });
  for (const w of changes.warnings ?? []) warnings.push({ code: 'find-warning', message: w });

  // 6. Positive evidence that no DDL touched the tables since find stopped.
  await c.query('ROLLBACK');
  const scannedUntil = await readPosition(c);
  for (const [name, t] of touched) {
    if (refusals.some((r) => r.code === 'schema-changed' && tname(r.schema, r.table) === name)) continue;
    const ev = (await ctx.hooks.planScan?.(t)) ?? (await scanDdl(c, t, changes.window.end, scannedUntil, meter));
    if (ev.kind === 'ddl') refuse('schema-changed', t, `${name} was changed by DDL after the find window (at ${ev.at.join(', ')}). The undo would use wrong column names. No SQL is produced.`);
    else if (ev.kind === 'unproven') refuse('schema-unproven', t, `Cannot prove ${name} is unchanged since find: ${ev.reason}. No SQL is produced.`);
  }
  warnings.push({ code: 'stale-plan', message: 'Conflicts are true when the plan was made only. A hand-run undo.sql guards each statement but is not an atomic, locked apply.' });

  // 7. Text.
  const statements: string[] = [];
  if (!refusals.some((r) => NO_STATEMENTS.has(r.code))) {
    for (const op of operations) {
      const name = tname(op.schema, op.table);
      const info = (infos.get(name) ?? usable.get(name)) as TableInfo;
      try {
        statements.push(renderOperation(op, info, new Set(unproven.get(name)?.keys() ?? []), statements.length));
      } catch (err) {
        if (!(err instanceof ValueError)) throw err;
        refuse('unsupported-value', op, err.message);
        break;
      }
      meter.add(statements[statements.length - 1]?.length ?? 0, 'plan:sql');
    }
  }
  const withoutStatements = refusals.some((r) => NO_STATEMENTS.has(r.code));
  const sql = renderSql({ statements: withoutStatements ? [] : statements, conflicts, refusals, withoutStatements });
  meter.add(sql.length * 2, 'plan:sql');

  const [vr] = await c.query<import('mysql2/promise').RowDataPacket[]>('SELECT VERSION() AS v, @@server_id AS sid, @@server_uuid AS uuid');
  const plannedAt = new Date(await readServerClockMs(c)).toISOString();
  const count = (k: PlanOperation['kind']) => operations.filter((o) => o.kind === k).length;
  const plan: Plan = {
    formatVersion: 3,
    sql,
    applicable: refusals.length === 0 && conflicts.length === 0,
    operations,
    conflicts,
    refusals,
    warnings,
    stats: { transactions: selected.length, rows: { insert: count('insert'), update: count('update'), delete: count('delete') }, skipped: rev.skipped },
    source: {
      serverVersion: String(vr[0]?.v),
      serverId: Number(vr[0]?.sid),
      serverUuid: String(vr[0]?.uuid),
      findWindow: { start: changes.window.start as BinlogPosition, end: changes.window.end },
      scannedUntil,
      transactionIds: selected.map((t) => t.id),
      tables: [...touched].map(([name, t]) => ({
        ...t,
        fingerprint: changes.tables.find((x) => x.schema === t.schema && x.table === t.table)?.fingerprint ?? null,
        keyColumns: infos.has(name) ? (chooseKey(infos.get(name) as TableInfo)?.columns ?? null) : null,
      })),
      plannedAt,
    },
  };
  return finishPlan(plan);
}

/** Shallow-freezes the plan and keeps row data out of console output. */
export function finishPlan(plan: Plan): Plan {
  Object.defineProperty(plan, inspect.custom, {
    enumerable: false,
    value: () =>
      `Plan { applicable: ${plan.applicable}, operations: ${plan.operations.length}, conflicts: ${plan.conflicts.length}, refusals: ${plan.refusals.length}, warnings: ${plan.warnings.length} }`,
  });
  return Object.freeze(plan);
}
