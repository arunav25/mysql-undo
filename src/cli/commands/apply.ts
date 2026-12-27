import { readFile, stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ApplyOutcomeUnknownError, parsePlan } from '../../index.js';
import type { Ctx, Outcome } from '../context.js';
import type { ApplyArgs } from '../options.js';
import { UsageError } from '../options.js';
import { sanitize } from '../sanitize.js';
import { applySummaryText, appliedText, conflictText, reasonText } from '../render-text.js';

/** The parser limit. Checked with stat before the file is read. */
const MAX_PLAN_BYTES = 64 * 1024 * 1024;

export const UNKNOWN_OUTCOME_TEXT =
  'UNKNOWN OUTCOME: COMMIT was sent and the reply was lost. The changes may or may not be committed. ' +
  'Do not run this plan again. Check the table first (mysql-undo --last ...), and compare it with what you expect.';

async function readPlanText(path: string): Promise<string> {
  try {
    const st = await stat(path);
    if (!st.isFile()) throw new UsageError(`Cannot read ${path}: not a regular file`);
    if (st.size > MAX_PLAN_BYTES) throw new UsageError(`Cannot read ${path}: larger than 64 MiB`);
    return await readFile(path, 'utf8');
  } catch (err) {
    if (err instanceof UsageError) throw err;
    throw new UsageError(`Cannot read ${path}: ${(err as { code?: string }).code ?? 'error'}`);
  }
}

export async function applyCommand(args: ApplyArgs, ctx: Ctx): Promise<Outcome> {
  const prompter = ctx.io.prompter;
  // Without a person to ask and without --yes there is nothing to wait for: refuse now, before stdin is touched.
  if (!args.yes && !prompter.interactive) {
    const message = 'Refusing to apply without confirmation: no terminal and no --yes.';
    ctx.note([message]);
    return { exitCode: 2, error: { code: 'NO_TERMINAL', message, hint: 'Run it in a terminal, or add --yes after reviewing the plan' } };
  }
  const path = resolve(ctx.io.cwd, args.planFile);
  const plan = parsePlan(await readPlanText(path));
  const { undo } = await ctx.connect(args);

  // The same checks that apply repeats under row locks. --yes does not skip them.
  const check = await undo.checkPlan(plan);
  if (!check.ok) {
    ctx.say(['Cannot apply this plan now:', ...check.reasons.map((r) => ctx.scrub(reasonText(r))), ...check.conflicts.map(conflictText), 'Nothing was written.']);
    return {
      exitCode: 2,
      result: { reasons: check.reasons, conflicts: check.conflicts },
      error: { code: 'APPLY_REFUSED', message: 'The plan did not pass the checks. Nothing was written.', details: { reasons: check.reasons, conflicts: check.conflicts } },
    };
  }

  ctx.say(applySummaryText(plan, check));
  if (!args.yes) {
    const rows = plan.stats.rows.insert + plan.stats.rows.update + plan.stats.rows.delete;
    const tables = sanitize([...new Set(plan.operations.map((o) => `${o.schema}.${o.table}`))].join(', '));
    const answer = await prompter.line(`\nType "apply" to change ${rows} row(s) in ${tables}, or anything else to stop: `);
    if (answer === null || answer.trim() !== 'apply') {
      const message = 'Stopped. Nothing was written.';
      ctx.note([message]);
      return { exitCode: 2, error: { code: 'STOPPED', message } };
    }
  }

  ctx.phase = 'in-apply';
  const result = await undo.apply(plan);
  ctx.say(appliedText(result));
  return { exitCode: 0, result: { status: result.status, rows: result.rows, tables: result.tables, warnings: result.warnings.map((w) => ({ code: w.code, message: w.message })) } };
}

export const isUnknownOutcome = (err: unknown): boolean => err instanceof ApplyOutcomeUnknownError;
