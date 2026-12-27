import type { ApplyReason, ApplyResult, Conflict, DoctorResult, FindResult, Plan, PlanCheck, PlanWarning, RefusedTable } from '../index.js';
import { sanitize } from './sanitize.js';
import { viewCell, type ChangeView, type ImageView, type TransactionView } from './view.js';

const s = sanitize;
const MAX_LISTED = 200;
const MAX_KEY_SAMPLES = 5;

function image(label: string, img: ImageView | null): string[] {
  if (!img) return [];
  const cells = img.columns.map((c) => `${s(c.name)}=${c.cell.text}`).join(' ');
  return [`        ${label} ${cells}${img.omittedColumns > 0 ? ` (+${img.omittedColumns} more columns)` : ''}`];
}

function change(c: ChangeView): string[] {
  return [`      ${s(c.schema)}.${s(c.table)} ${c.op.toUpperCase()}`, ...image('before:', c.before), ...image('after: ', c.after)];
}

export function counts(t: { counts: TransactionView['counts'] }): string {
  return t.counts
    .map((c) => {
      const ops = (['insert', 'update', 'delete'] as const).filter((o) => c[o] > 0).map((o) => `${c[o]} ${o}`);
      return `${s(c.schema)}.${s(c.table)}: ${ops.join(', ')}`;
    })
    .join('; ');
}

export function refusedTablesText(refused: RefusedTable[]): string[] {
  if (refused.length === 0) return [];
  const out = [`${refused.length} table(s) could not be proven safe. Their changes are not offered:`];
  for (const r of refused) {
    out.push(`  REFUSED  ${s(r.schema)}.${s(r.table)}  ${r.code}  ${s(r.message)}`);
    if (r.hint) out.push(`           ${s(r.hint)}`);
    if (r.withheld.length > 0) out.push(`           not selectable: ${r.withheld.length} transaction(s) that also touched this table`);
  }
  out.push('');
  return out;
}

/** The numbered list of transactions with a bounded sample of each. */
export function listText(found: FindResult, views: TransactionView[], title: string): string[] {
  const out = [title, ''];
  for (const w of found.warnings) out.push(`warning: ${s(w)}`);
  if (found.warnings.length > 0) out.push('');
  out.push(...refusedTablesText(found.refusedTables ?? []));
  for (const t of views.slice(0, MAX_LISTED)) {
    out.push(`${String(t.number).padStart(3)}. ${t.time}  ${counts(t)}`);
    out.push(`      id ${t.id}`);
    out.push(`      ${t.totalChanges} row change(s); showing ${t.sample.length}`);
    for (const c of t.sample) out.push(...change(c));
    for (const w of t.warnings) out.push(`      warning: ${s(w)}`);
    if (t.clientText) out.push(`      client text (untrusted, not checked): ${s(t.clientText.text)}${t.clientText.truncated ? '...' : ''}`);
    out.push('');
  }
  if (views.length > MAX_LISTED) out.push(`... and ${views.length - MAX_LISTED} more (use --json for all)`, '');
  return out;
}

function keyText(key: Record<string, unknown>): string {
  return Object.entries(key)
    .map(([k, v]) => `${s(k)}=${viewCell(v as never, undefined).text}`)
    .join(' ');
}

export function conflictText(c: Conflict): string {
  const cols = c.columns && c.columns.length > 0 ? ` columns: ${c.columns.map(s).join(', ')}` : '';
  return `  conflict ${c.kind} on ${s(c.schema)}.${s(c.table)} key ${keyText(c.key)}${cols}`;
}

export function reasonText(r: ApplyReason): string {
  return `  ${r.code}: ${s(r.message)}`;
}

/** Why a plan cannot be applied. */
export function notApplicableText(plan: Plan): string[] {
  const out = ['Cannot undo this safely:'];
  for (const r of plan.refusals) out.push(`  ${r.code}: ${s(r.schema)}.${s(r.table)}: ${s(r.reason)}`);
  if (plan.conflicts.length > 0) out.push(`${plan.conflicts.length} conflict(s): the rows changed again after the damage.`);
  for (const c of plan.conflicts.slice(0, 20)) out.push(conflictText(c));
  if (plan.conflicts.length > 20) out.push(`  ... and ${plan.conflicts.length - 20} more`);
  out.push('Nothing was written.');
  return out;
}

export function warningText(w: PlanWarning): string {
  return `warning: ${s(w.message)}`;
}

/** What apply will change, shown before the prompt. */
export function applySummaryText(plan: Plan, check: PlanCheck): string[] {
  const out = ['Checked now, before any change:'];
  out.push(`  server identity: same server as the plan (${plan.source.serverVersion})`);
  out.push(`  live check: ${check.ok ? 'every row still holds the value the plan expects' : 'FAILED'}`);
  out.push('', 'This will change:');
  const perTable = new Map<string, { insert: number; update: number; delete: number }>();
  for (const op of plan.operations) {
    const k = `${op.schema}.${op.table}`;
    const t = perTable.get(k) ?? { insert: 0, update: 0, delete: 0 };
    t[op.kind] += 1;
    perTable.set(k, t);
  }
  for (const [k, t] of perTable) {
    out.push(`  ${s(k)}: ${t.insert} insert, ${t.update} update, ${t.delete} delete`);
    const keys = plan.operations.filter((o) => `${o.schema}.${o.table}` === k).slice(0, MAX_KEY_SAMPLES);
    for (const o of keys) out.push(`    ${o.kind.toUpperCase()} key ${keyText(o.key)}`);
    const rest = plan.operations.filter((o) => `${o.schema}.${o.table}` === k).length - keys.length;
    if (rest > 0) out.push(`    ... and ${rest} more rows`);
  }
  for (const w of check.warnings) out.push(warningText(w));
  return out;
}

export function appliedText(r: ApplyResult): string[] {
  const out = [`Applied. ${r.rows.insert} insert, ${r.rows.update} update, ${r.rows.delete} delete, committed in one transaction.`];
  for (const t of r.tables) out.push(`  ${s(t.schema)}.${s(t.table)}: ${t.insert} insert, ${t.update} update, ${t.delete} delete`);
  for (const w of r.warnings) out.push(warningText(w));
  return out;
}

export function doctorText(r: DoctorResult): string[] {
  const out = [`MySQL ${s(r.serverVersion)}, account ${s(r.account)}, database ${r.schema === null ? '(none in the URL)' : s(r.schema)}`, ''];
  const tag = { pass: 'PASS', warn: 'WARN', fail: 'FAIL', unknown: '????' } as const;
  for (const c of r.checks) {
    const scope = c.needed === 'apply' ? ' (only for apply)' : '';
    out.push(`${tag[c.status]}  ${c.id}${scope}: found ${s(c.found)}, expected ${s(c.expected)}`);
    if (c.note) out.push(`      ${s(c.note)}`);
    if (c.fix && c.status !== 'pass') {
      out.push('      Fix (run as an administrator; nothing was run for you):');
      for (const f of c.fix) out.push(`        ${s(f)}`);
    }
  }
  const n = (st: string) => r.checks.filter((c) => c.status === st).length;
  out.push('', `${n('fail')} failed, ${n('warn')} warning(s), ${n('unknown')} not proven, ${n('pass')} passed.`);
  return out;
}
