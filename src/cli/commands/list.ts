import { lstat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { writePlanFiles, type FindResult, type Transaction } from '../../index.js';
import type { Ctx, Outcome } from '../context.js';
import type { ListArgs } from '../options.js';
import { CHOOSE_HINT, parseChoose, UsageError } from '../options.js';
import { counts, listText, notApplicableText, refusedTablesText, warningText } from '../render-text.js';
import { imageJson, viewTransactions, type TransactionView } from '../view.js';

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (err) {
    if ((err as { code?: string }).code === 'ENOENT') return false;
    throw err;
  }
}

/** `undo.sql` and `undo.plan.json`, or the first free `undo-N` pair. Never a name that exists. */
async function outputNames(dir: string, ctx: Ctx): Promise<{ sql: string; plan: string } | { stopped: string }> {
  const pair = (stem: string) => ({ sql: `${stem}.sql`, plan: `${stem}.plan.json` });
  const taken = async (p: { sql: string; plan: string }) => (await exists(join(dir, p.sql))) || (await exists(join(dir, p.plan)));
  const first = pair('undo');
  if (!(await taken(first))) return first;
  const existing = (await exists(join(dir, first.sql))) ? first.sql : first.plan;
  if (!ctx.io.prompter.interactive) {
    return { stopped: `${existing} already exists. Existing files are never overwritten. Use --out-dir, or move the file.` };
  }
  let alt = pair('undo-2');
  for (let n = 2; await taken(alt); n++) alt = pair(`undo-${n + 1}`);
  const answer = await ctx.io.prompter.line(`${existing} exists. Write ${alt.sql} and ${alt.plan} instead? The old files stay as they are. [y/N] `);
  if (answer?.trim().toLowerCase() !== 'y') return { stopped: 'Stopped. Nothing was written.' };
  return alt;
}

interface ChosenView {
  number: number;
  id: string;
  time: string;
  tables: string[];
  counts: TransactionView['counts'];
}

/** Numbers and ids to transactions of this window, in list order. An id that is not here is an error: never another transaction. */
function resolveChoice(selectors: Array<number | string>, found: FindResult, withheld: Array<{ number: number; id: string; refusedTables: string[] }>): number[] {
  const indexes = new Set<number>();
  for (const sel of selectors) {
    if (typeof sel === 'number') {
      const w = withheld.find((x) => x.number === sel);
      if (w) throw new UsageError(`Transaction ${sel} is not available (refused table ${w.refusedTables.join(', ')})`);
      if (!found.transactions[sel - 1]) throw new UsageError(`Transaction ${sel} is not available (the list has ${found.transactions.length})`, CHOOSE_HINT);
      indexes.add(sel - 1);
      continue;
    }
    const at = found.transactions.findIndex((t) => t.id === sel);
    if (at >= 0) {
      indexes.add(at);
      continue;
    }
    const w = withheld.find((x) => x.id === sel);
    if (w) throw new UsageError(`Transaction ${sel} is not available (refused table ${w.refusedTables.join(', ')})`);
    throw new UsageError(`Transaction ${sel} is not in this window. It may have left the window since the list was shown.`, 'Run the listing again and choose from the new list');
  }
  return [...indexes].sort((a, b) => a - b);
}

const chosenView = (t: Transaction, number: number): ChosenView => ({
  number,
  id: t.id,
  time: t.time,
  tables: [...new Set(t.counts.map((c) => `${c.schema}.${c.table}`))],
  counts: t.counts,
});

const txJson = (t: TransactionView) => ({
  number: t.number,
  id: t.id,
  time: t.time,
  counts: t.counts,
  changes: t.totalChanges,
  sample: t.sample.map((c) => ({ schema: c.schema, table: c.table, op: c.op, before: imageJson(c.before), after: imageJson(c.after) })),
  warnings: t.warnings,
  ...(t.clientText ? { clientText: { text: t.clientText.text, truncated: t.clientText.truncated, trust: 'untrusted-client-text' } } : {}),
});

export async function listCommand(args: ListArgs, ctx: Ctx): Promise<Outcome> {
  const { undo } = await ctx.connect(args);
  const found = await undo.find({
    since: args.last,
    ...(args.table !== undefined ? { table: args.table } : {}),
    ...(args.maxTables !== undefined ? { maxTables: args.maxTables } : {}),
  });
  const views = viewTransactions(found);
  const refused = found.refusedTables ?? [];
  // Transactions withheld because they touched a refused table get numbers after the others, so choosing one is a clear error.
  const withheld = new Map<string, string[]>();
  for (const r of refused) for (const id of r.withheld) withheld.set(id, [...(withheld.get(id) ?? []), `${r.schema}.${r.table}`]);
  const withheldList = [...withheld].map(([id, tables], i) => ({ number: views.length + i + 1, id, refusedTables: tables }));
  const scope = args.table !== undefined ? `on ${args.table}` : 'on every table of the database';
  const base = {
    window: found.window,
    complete: found.complete,
    transactions: views.map(txJson),
    withheld: withheldList,
    refusedTables: refused,
    chosen: null as ChosenView[] | null,
    files: null as { sql: string; plan: string; mode: string } | null,
  };
  const warnings = [...found.warnings];

  if (views.length === 0) {
    if (refused.length > 0) {
      ctx.say([...refusedTablesText(refused), 'No transaction can be offered.']);
      return { exitCode: 2, result: base, error: { code: 'ALL_TABLES_REFUSED', message: 'Every table with changes was refused, so no transaction can be offered.' }, warnings };
    }
    ctx.say([
      `Nothing found in the last ${args.last} ${scope}.`,
      'This is not proof that nothing changed: the log may not reach back that far (retention), or the user may not see the table.',
    ]);
    ctx.note(found.warnings.map((w) => ctx.scrub(`warning: ${w}`)));
    return { exitCode: 1, result: base, error: { code: 'NOTHING_FOUND', message: `Nothing found in the last ${args.last}.` }, warnings };
  }

  ctx.say(listText(found, views, `Changes in the last ${args.last} ${scope} (server time ${found.window.serverTime}):`));
  for (const w of withheldList) ctx.say([`${String(w.number).padStart(3)}. not selectable: touched refused table(s) ${w.refusedTables.join(', ')}`]);

  let chosen = args.choose;
  if (chosen === undefined) {
    if (!ctx.io.prompter.interactive) {
      ctx.note([
        'No terminal: pass --choose to pick a transaction. Nothing was written.',
        'Choose by id (--choose <id>, shown with each transaction) when you run it a second time: the numbers change when the window moves.',
      ]);
      return { exitCode: 0, result: base, warnings };
    }
    const answer = await ctx.io.prompter.line('Number(s) of the transactions to undo, comma separated (Enter to stop): ');
    if (answer === null || answer.trim() === '') {
      ctx.note(['Nothing chosen. Nothing was written.']);
      return { exitCode: 0, result: base, warnings };
    }
    chosen = parseChoose(answer) ?? [];
  }
  const picked = resolveChoice(chosen, found, withheldList);
  const chosenTx = picked.map((i) => found.transactions[i] as Transaction);
  const chosenViews = picked.map((i) => chosenView(found.transactions[i] as Transaction, i + 1));

  const forPlan: FindResult = { ...found };
  delete forPlan.refusedTables;
  const plan = await undo.plan({ ...forPlan, transactions: chosenTx });
  const planInfo = { applicable: plan.applicable, stats: plan.stats, warnings: plan.warnings.map((w) => ({ code: w.code, message: w.message })) };
  base.chosen = chosenViews;
  if (!plan.applicable) {
    ctx.say(notApplicableText(plan));
    return { exitCode: 2, result: { ...base, plan: planInfo }, error: { code: 'PLAN_NOT_APPLICABLE', message: 'The plan cannot be applied safely. Nothing was written.' }, warnings };
  }

  const dir = resolve(ctx.io.cwd, args.outDir ?? '.');
  const names = await outputNames(dir, ctx);
  if ('stopped' in names) {
    ctx.note([names.stopped]);
    return { exitCode: 2, result: { ...base, plan: planInfo }, error: { code: 'OUTPUT_EXISTS', message: names.stopped }, warnings };
  }
  await writePlanFiles(plan, { sql: join(dir, names.sql), plan: join(dir, names.plan) });
  const shown = (n: string) => (args.outDir === undefined ? n : join(args.outDir, n));
  base.files = { sql: shown(names.sql), plan: shown(names.plan), mode: '0600' };
  for (const w of plan.warnings) ctx.note([warningText(w)]);
  ctx.say([
    'Chosen:',
    ...chosenViews.map((c) => `  ${c.number}. ${c.id}  ${c.time}  ${counts(c)}`),
    `Wrote ${base.files.sql} and ${base.files.plan} (mode 0600: they contain row data). Nothing was applied.`,
    `Review ${base.files.sql}, then: mysql-undo apply ${base.files.plan}`,
  ]);
  return { exitCode: 0, result: { ...base, plan: planInfo }, warnings };
}

