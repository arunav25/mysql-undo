import { readFileSync } from 'node:fs';
import { ApplyFailedError, ApplyRefusedError, createUndo, UndoError, type CreateUndoOptions, type Undo } from '../index.js';
import { applyCommand, UNKNOWN_OUTCOME_TEXT } from './commands/apply.js';
import { doctorCommand } from './commands/doctor.js';
import { listCommand } from './commands/list.js';
import { Ctx, type Outcome } from './context.js';
import { exitFor, type ExitCode } from './exit.js';
import { helpText } from './help.js';
import type { Io } from './io.js';
import { commandOf, parseCommandLine, UsageError, wantsJson, type Command } from './options.js';
import { jsonText, sanitize } from './sanitize.js';

function version(): string {
  try {
    const pkg = JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

/** Turns any thrown value into an outcome. Text comes from our own errors only; anything else is scrubbed and reported as internal. */
function errorOutcome(err: unknown, ctx: Ctx): Outcome {
  if (err instanceof UsageError) {
    return { exitCode: 3, error: { code: 'USAGE', message: err.message, ...(err.hint ? { hint: err.hint } : {}) } };
  }
  const exitCode = exitFor(err, ctx.phase);
  if (err instanceof UndoError) {
    const message = err.code === 'APPLY_OUTCOME_UNKNOWN' ? UNKNOWN_OUTCOME_TEXT : err.message;
    const details =
      err instanceof ApplyRefusedError
        ? { reasons: err.reasons, conflicts: err.conflicts }
        : err instanceof ApplyFailedError
          ? { rollback: err.rollback, writesStarted: err.writesStarted }
          : undefined;
    return {
      exitCode,
      ...(err instanceof ApplyRefusedError ? { result: details } : {}),
      error: { code: err.code, message, ...(err.hint ? { hint: err.hint } : {}), ...(details ? { details } : {}) },
    };
  }
  const text = String((err as Error)?.message ?? 'unknown error');
  const note = ctx.phase === 'in-apply' ? ' Could not tell whether anything was written.' : ' Nothing was written.';
  return { exitCode, error: { code: ctx.phase === 'in-apply' ? 'APPLY_OUTCOME_UNKNOWN' : 'INTERNAL', message: `Internal error: ${ctx.scrub(text).slice(0, 300)}.${note}` } };
}

function debugLines(err: unknown, ctx: Ctx): string[] {
  const out: string[] = [];
  for (let e: unknown = err, depth = 0; e !== undefined && depth < 5; depth++) {
    const x = e as { name?: string; stack?: string; message?: string; cause?: unknown };
    out.push(`debug: ${x.name ?? 'Error'}: ${String(x.stack ?? x.message ?? e).slice(0, 2000)}`);
    e = x.cause;
  }
  return out.map((l) => ctx.scrub(l));
}

function scrubDeep(v: unknown, scrub: (t: string) => string): unknown {
  if (typeof v === 'string') return scrub(v);
  if (Array.isArray(v)) return v.map((x) => scrubDeep(x, scrub));
  if (v !== null && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, scrubDeep(x, scrub)]));
  return v;
}

/** Error text comes from the driver or the SDK, so it is scrubbed. Conflicts hold row values from the database: they are not. */
function cleanError(e: NonNullable<Outcome['error']>, scrub: (t: string) => string): NonNullable<Outcome['error']> {
  const details = e.details as { conflicts?: unknown } | undefined;
  const { conflicts, ...rest } = details ?? {};
  return {
    code: e.code,
    message: scrub(e.message),
    ...(e.hint !== undefined ? { hint: scrub(e.hint) } : {}),
    ...(e.details !== undefined ? { details: { ...(scrubDeep(rest, scrub) as object), ...(conflicts !== undefined ? { conflicts } : {}) } } : {}),
  };
}

function render(outcome: Outcome, command: Command, ctx: Ctx): void {
  const error = outcome.error ? cleanError(outcome.error, ctx.scrub) : undefined;
  const warnings = (outcome.warnings ?? []).map((w) => ctx.scrub(w));
  if (ctx.json) {
    const doc = {
      ok: outcome.exitCode === 0,
      command,
      exitCode: outcome.exitCode,
      ...(outcome.result !== undefined ? { result: outcome.result } : {}),
      ...(error ? { error: { code: error.code, message: error.message, hint: error.hint ?? null, ...(error.details !== undefined ? { details: error.details } : {}) } } : {}),
      warnings,
    };
    ctx.io.out(`${jsonText(doc, 2)}\n`);
  }
  const e = error;
  // Codes whose commands already explained themselves in the report.
  const quiet = new Set(['NOTHING_FOUND', 'ALL_TABLES_REFUSED', 'NO_TERMINAL', 'STOPPED', 'OUTPUT_EXISTS', 'PLAN_NOT_APPLICABLE']);
  if (e && !quiet.has(e.code) && !(e.code === 'APPLY_REFUSED' && command === 'apply' && outcome.result !== undefined)) {
    ctx.note([`${e.code === 'USAGE' ? 'Usage error' : 'Error'}: ${sanitize(e.message)}`]);
    if (e.hint) ctx.note([`Hint: ${sanitize(e.hint)}`]);
    if (e.code === 'USAGE') ctx.note(['Try: mysql-undo --help']);
    const d = e.details as { reasons?: Array<{ code: string; message: string }>; conflicts?: unknown[] } | undefined;
    for (const r of d?.reasons ?? []) ctx.note([`  ${r.code}: ${sanitize(r.message)}`]);
  }
}

/** Runs the CLI. Returns the exit code. Never calls process.exit. */
export async function main(argv: string[], io: Io, factory: (options: CreateUndoOptions) => Undo = createUndo): Promise<ExitCode> {
  const json = wantsJson(argv);
  const envUrl = io.env.DATABASE_URL;
  const ctx = new Ctx(io, json, argv.includes('--debug'), factory);
  if (envUrl) ctx.addSecret(envUrl);
  let command: Command = commandOf(argv);
  let outcome: Outcome;
  const off = io.onInterrupt(() => ctx.interrupt());
  let err: unknown;
  try {
    const req = parseCommandLine(argv);
    if ('help' in req) {
      io.out(helpText(req.help));
      return 0;
    }
    if ('version' in req) {
      io.out(`${version()}\n`);
      return 0;
    }
    command = req.command;
    // The password flag is known now. Scrub it even before the connection is resolved.
    if (req.password !== undefined) {
      ctx.addSecret(`mysql://u:${encodeURIComponent(req.password)}@h`);
    }
    outcome =
      req.command === 'list' ? await listCommand(req, ctx) : req.command === 'apply' ? await applyCommand(req, ctx) : await doctorCommand(req, ctx);
  } catch (e) {
    err = e;
    outcome = errorOutcome(e, ctx);
  } finally {
    off();
    await ctx.close();
  }
  render(outcome, command, ctx);
  if (err !== undefined && ctx.debug && !(err instanceof UsageError)) ctx.note(debugLines(err, ctx));
  return outcome.exitCode;
}
