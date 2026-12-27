import { ApplyFailedError, ApplyOutcomeUnknownError, ApplyRefusedError, ArgumentError, ClosedError, MemoryLimitError, PlanFileError, UndoError } from '../errors.js';
import type { Conn } from '../db/session.js';
import { mapDriverError, SessionSettingsError } from '../db/session.js';
import { MemoryMeter, estimateImage } from '../memory.js';
import { parsePlan, serializePlan, PLAN_FORMAT_VERSION } from '../plan/serialize.js';
import { checkPlanConsistency } from '../plan/validate.js';
import type { Conflict, Plan, PlanWarning } from '../plan/types.js';
import type { ConnectionConfig } from '../args.js';
import type { Redactor } from '../redact.js';
import type { PlanCheck, TableInfo } from '../types.js';
import { cascadeReasons } from './fk.js';
import { checkSchemaUnderLock, checkServer, checkTables, planTables, type LiveTable } from './live-check.js';
import { lockAndCompare, lockBudget, overBudget } from './lock.js';
import { APPLY_COMMIT_WAIT_MS, APPLY_MAX_OPERATIONS, type ApplyHooks, type ApplyOptions, type ApplyReason, type ApplyResult } from './types.js';
import { Mismatch, readBack, runStatement } from './write.js';

export interface ApplyContext {
  config: ConnectionConfig;
  redactor: Redactor;
  maxMemoryBytes: number;
  hooks: ApplyHooks;
  /** Opened sessions are tracked by the caller, so close() and the deadline can destroy them. */
  openCheck: () => Promise<Conn>;
  openWrite: () => Promise<Conn>;
  release: (c: Conn) => Promise<void>;
  /** The deadline fired before the commit mark. */
  deadlineHit: () => boolean;
  /** close() was called. */
  closing: () => boolean;
  /** Called at the commit mark: the deadline no longer applies. */
  markCommit: () => void;
}

type Phase = 'validate' | 'lock' | 'write' | 'readback' | 'commit';

/** Per plan object, for this process. Other processes and plan files are stopped by the re-check under locks. */
const used = new WeakMap<object, 'running' | 'applied' | 'unknown'>();

/** Thrown inside apply to leave through the one place that rolls back. */
class Refuse extends Error {
  readonly reasons: ApplyReason[];
  readonly conflicts: Conflict[];
  constructor(reasons: ApplyReason[], conflicts: Conflict[] = []) {
    super('refused');
    this.reasons = reasons;
    this.conflicts = conflicts;
  }
}

const refuse = (code: ApplyReason['code'], message: string): never => {
  throw new ApplyRefusedError([{ code, message }]);
};

const LOCK_ERRNOS = new Set([1205, 1213, 3024]);
const errnoOf = (e: unknown) => (e as { errno?: number }).errno;

async function rollbackQuietly(conn: Conn | undefined): Promise<'confirmed' | 'by-server'> {
  if (!conn) return 'confirmed';
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([
      conn.query('ROLLBACK'),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('rollback timed out')), 10_000);
      }),
    ]);
    return 'confirmed';
  } catch {
    conn.destroy();
    return 'by-server';
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The only function that sends COMMIT, and the only one that opens a write session.
 * Phases: validate, lock (and re-check), write, read back, commit. Any error before COMMIT is sent rolls everything back.
 * Any error after COMMIT is sent is `unknown`: the outcome cannot be told from here.
 */
export async function runApply(ctx: ApplyContext, input: Plan, options: ApplyOptions): Promise<ApplyResult> {
  void options;
  if (typeof input !== 'object' || input === null || !Array.isArray(input.operations)) throw new ArgumentError('plan is not a Plan');
  const prior = used.get(input);
  if (prior === 'running') refuse('already-running', 'This plan is being applied.');
  if (prior === 'applied') refuse('already-applied', 'This plan was already applied in this process. Nothing was written.');
  if (prior === 'unknown') refuse('outcome-unknown-earlier', 'An earlier apply of this plan ended with an unknown outcome. Inspect the tables with find() and plan() first.');
  used.set(input, 'running');
  let outcome: 'applied' | 'unknown' | undefined;
  try {
    const result = await applyOnce(ctx, input, (o) => {
      outcome = o;
    });
    return result;
  } finally {
    if (outcome) used.set(input, outcome);
    else used.delete(input);
  }
}

/** Step 1: the offline checks. Returns the plan copy that went through the file parser, or throws ApplyRefusedError. */
function offlineCheck(ctx: Pick<ApplyContext, 'maxMemoryBytes' | 'hooks'>, input: Plan): Plan {
  if ((input as { formatVersion?: unknown }).formatVersion !== PLAN_FORMAT_VERSION) {
    throw new PlanFileError('version', `plan version ${String((input as { formatVersion?: unknown }).formatVersion)} is not supported by this release (supports ${PLAN_FORMAT_VERSION}). Run plan() again.`);
  }
  const meter = new MemoryMeter(ctx.maxMemoryBytes, 'Select fewer transactions, or raise maxMemoryBytes');
  for (const op of input.operations) meter.add(estimateImage(op.target) + estimateImage(op.expect) + estimateImage(op.key), 'apply:plan');
  let plan: Plan;
  try {
    plan = parsePlan(serializePlan(input));
  } catch (err) {
    if (err instanceof UndoError) throw err;
    throw new ArgumentError('plan is not a valid Plan');
  }
  if (ctx.hooks.mutatePlan) plan = ctx.hooks.mutatePlan(plan);
  const early: ApplyReason[] = [];
  if (!plan.applicable || plan.refusals.length > 0 || plan.conflicts.length > 0) {
    early.push({ code: 'not-applicable', message: `The plan is not applicable: ${plan.refusals.length} refusal(s), ${plan.conflicts.length} conflict(s).` });
    for (const r of plan.refusals) early.push({ code: 'not-applicable', schema: r.schema, table: r.table, message: `${r.code}: ${r.reason}` });
  }
  if (plan.operations.length === 0) early.push({ code: 'empty-plan', message: 'The plan has nothing to apply.' });
  if (plan.operations.length > APPLY_MAX_OPERATIONS) {
    early.push({ code: 'too-many-operations', message: `The plan has ${plan.operations.length} operations; apply handles at most ${APPLY_MAX_OPERATIONS} in one transaction.` });
  }
  if (early.length === 0) early.push(...checkPlanConsistency(plan));
  if (early.length > 0) throw new ApplyRefusedError(early, [...plan.conflicts]);
  return plan;
}

interface LiveOutcome {
  reasons: ApplyReason[];
  server: { serverId: number; serverUuid: string };
  live: { tables: Map<string, LiveTable> };
  infos: Map<string, TableInfo>;
}

/** Step 2: the early live check on a read session: server identity, tables, values, cascades. First failing stage wins. */
async function liveChecks(ctx: Pick<ApplyContext, 'hooks'>, check: Conn, plan: Plan): Promise<LiveOutcome> {
  const server = await checkServer(check, plan);
  const none = { tables: new Map<string, LiveTable>() };
  if (server.reasons.length > 0) return { reasons: server.reasons, server, live: none, infos: new Map() };
  const live = await checkTables(check, plan);
  if (live.reasons.length > 0) return { reasons: live.reasons, server, live, infos: new Map() };
  const infos = new Map<string, TableInfo>([...live.tables].map(([k, v]) => [k, v.info]));
  const budget = overBudget(lockBudget(plan, infos));
  if (budget.length > 0) return { reasons: budget, server, live, infos };
  if (!ctx.hooks.liftDefaults?.cascadingFk) {
    const fk = await cascadeReasons(check, plan, planTables(plan));
    if (fk.length > 0) return { reasons: fk, server, live, infos };
  }
  return { reasons: [], server, live, infos };
}

/**
 * The offline and early live checks of apply, without locks and without a write session.
 * `check` is a read session opened by the caller. Never throws ApplyRefusedError: refusals are returned.
 */
export async function checkPlanOnly(ctx: Pick<ApplyContext, 'maxMemoryBytes' | 'hooks'>, openCheck: () => Promise<Conn>, release: (c: Conn) => Promise<void>, input: Plan): Promise<PlanCheck> {
  if (typeof input !== 'object' || input === null || !Array.isArray(input.operations)) throw new ArgumentError('plan is not a Plan');
  let plan: Plan;
  try {
    plan = offlineCheck(ctx, input);
  } catch (err) {
    if (err instanceof ApplyRefusedError) return { ok: false, reasons: err.reasons, conflicts: err.conflicts, warnings: [] };
    throw err;
  }
  const check = await openCheck();
  try {
    const r = await liveChecks(ctx, check, plan);
    return { ok: r.reasons.length === 0, reasons: r.reasons, conflicts: [], warnings: [...plan.warnings] };
  } finally {
    await release(check);
  }
}

async function applyOnce(ctx: ApplyContext, input: Plan, setOutcome: (o: 'applied' | 'unknown') => void): Promise<ApplyResult> {
  // 1. Offline. Work on a deep copy that went through the file parser, so the caller cannot change it under us.
  const plan = offlineCheck(ctx, input);

  let phase: Phase = 'validate';
  let writesStarted = false;
  let statement = -1;
  let check: Conn | undefined;
  let conn: Conn | undefined;
  try {
    // 2. Early live check on a separate read session: server identity, tables, values, cascades.
    check = await ctx.openCheck();
    const { reasons: early, server, live, infos } = await liveChecks(ctx, check, plan);
    if (early.length > 0) throw new Refuse(early);

    await ctx.hooks.afterEarlyCheck?.();

    // 3. Lock, then re-check what is locked. Nothing is written yet.
    conn = await ctx.openWrite();
    phase = 'lock';
    await conn.query('START TRANSACTION');
    // A load balancer can send this connection to another server than the check session. Asked inside the transaction, so the
    // answer comes from the server that would take the writes, and before the first lock.
    const writer = await checkServer(conn, plan);
    if (writer.reasons.length > 0) {
      throw new Refuse([{ code: 'server-mismatch', message: 'The write connection reached another server than the one the plan was made on (is there a load balancer or proxy?). Nothing was written.' }]);
    }
    const locked = await lockAndCompare(conn, plan, infos);
    await ctx.hooks.afterLock?.();
    const schema = await checkSchemaUnderLock(check, plan, live.tables, ctx.maxMemoryBytes);
    // A cascading key can be added to a child table after the early check: DDL on a child is not blocked by our locks on the parent.
    // Look again now that the locks are held, before the first write.
    const cascades = ctx.hooks.liftDefaults?.cascadingFk ? [] : await cascadeReasons(check, plan, planTables(plan));
    if (locked.reasons.length + schema.length + cascades.length > 0) throw new Refuse([...locked.reasons, ...schema, ...cascades], locked.conflicts);

    // 4. Write in plan order. Each statement must match exactly one row.
    phase = 'write';
    for (const op of plan.operations) {
      const info = infos.get(`${op.schema}.${op.table}`) as TableInfo;
      statement = op.seq;
      await ctx.hooks.beforeStatement?.(op.seq);
      writesStarted = true;
      let matched = await runStatement(conn, op, info);
      const override = await ctx.hooks.afterStatement?.(op.seq, matched ?? -1);
      if (typeof override === 'number') matched = override;
      if (matched !== 1) {
        throw new Mismatch(
          `Statement ${op.seq + 1} of ${plan.operations.length} on ${op.schema}.${op.table} matched ${matched === null ? 'an unknown number of' : matched} rows, expected 1.`,
          `${op.schema}.${op.table}`,
          JSON.stringify(Object.keys(op.key)),
        );
      }
    }

    // 5. Read back what was written, still under the locks.
    phase = 'readback';
    statement = -1;
    await readBack(conn, plan.operations, infos);
    await ctx.hooks.beforeCommit?.({ threadId: (conn as unknown as { threadId: number }).threadId, destroy: () => conn?.destroy() });
    // A last look at the connection. If it is already gone, COMMIT cannot have been sent: that is a failure, not an unknown outcome.
    await conn.query('SELECT 1');

    // 6. COMMIT. From the mark on, every error means "unknown".
    const c = conn;
    phase = 'commit';
    ctx.markCommit();
    const send = async () => {
      let timer: NodeJS.Timeout | undefined;
      try {
        await Promise.race([
          c.query('COMMIT'),
          new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              c.destroy();
              reject(new Error('no reply to COMMIT'));
            }, ctx.hooks.commitWaitMs ?? APPLY_COMMIT_WAIT_MS);
          }),
        ]);
      } finally {
        clearTimeout(timer);
      }
    };
    await (ctx.hooks.commit ? ctx.hooks.commit(send, c) : send());
    setOutcome('applied');
    return result(plan, live.tables, server);
  } catch (err) {
    if (phase === 'commit') {
      setOutcome('unknown');
      conn?.destroy();
      const e = err as { errno?: number };
      throw new ApplyOutcomeUnknownError('the connection ended, or its reply was lost, after', e.errno, ctx.redactor.sanitize(err));
    }
    const rollback = await rollbackQuietly(conn);
    throw classify(ctx, err, { phase, writesStarted, statement, rollback });
  } finally {
    if (conn) await ctx.release(conn);
    if (check) await ctx.release(check);
  }
}

function classify(ctx: ApplyContext, err: unknown, s: { phase: Phase; writesStarted: boolean; statement: number; rollback: 'confirmed' | 'by-server' }): Error {
  if (err instanceof Refuse) return new ApplyRefusedError(err.reasons, err.conflicts);
  if (err instanceof ApplyRefusedError) return err;
  if (ctx.closing()) return new ClosedError();
  const cause = ctx.redactor.sanitize(err);
  const base = { writesStarted: s.writesStarted, rollback: s.rollback, cause };
  if (ctx.deadlineHit()) return new ApplyFailedError('The deadline (timeoutMs) passed before COMMIT.', base);
  if (err instanceof Mismatch) return new ApplyFailedError(err.message, { ...base, table: err.table, key: err.key });
  if (err instanceof SessionSettingsError) return new ApplyRefusedError([{ code: 'session-settings', message: err.message }]);
  if (err instanceof MemoryLimitError || err instanceof UndoError) return err;
  const errno = errnoOf(err);
  if (s.phase === 'lock' && errno !== undefined && LOCK_ERRNOS.has(errno)) {
    return new ApplyFailedError(`Could not take the locks (deadlock or lock wait, error ${errno}). Nothing was written; try again later.`, base);
  }
  const mapped = mapDriverError(err, ctx.redactor, ctx.config);
  if (mapped.code === 'PRIVILEGE') return mapped;
  const where = s.statement >= 0 ? `Statement ${s.statement + 1}` : `The ${s.phase} step`;
  const text = cause.message.slice(0, 200);
  return new ApplyFailedError(`${where} failed${errno === undefined ? '' : ` (error ${errno})`}: ${text}.`, base);
}

function result(plan: Plan, tables: ReadonlyMap<string, { triggers: string[] }>, server: { serverId: number; serverUuid: string }): ApplyResult {
  const per = new Map<string, ApplyResult['tables'][number]>();
  const rows = { insert: 0, update: 0, delete: 0 };
  for (const op of plan.operations) {
    const k = `${op.schema}.${op.table}`;
    const t = per.get(k) ?? { schema: op.schema, table: op.table, insert: 0, update: 0, delete: 0 };
    t[op.kind] += 1;
    rows[op.kind] += 1;
    per.set(k, t);
  }
  const warnings: PlanWarning[] = [];
  for (const [k, t] of tables) {
    if (t.triggers.length > 0) {
      const [schema, ...rest] = k.split('.');
      warnings.push({
        code: 'trigger', schema: schema as string, table: rest.join('.'), names: t.triggers,
        message: `${k} has triggers (${t.triggers.join(', ')}). They ran and may have changed other tables; apply cannot see that.`,
      });
    }
  }
  return { status: 'committed', rows, tables: [...per.values()], serverId: server.serverId, serverUuid: server.serverUuid, warnings };
}
