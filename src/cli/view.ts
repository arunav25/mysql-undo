import type { CellValue, ColumnInfo, FindResult, Row, RowChange, TableInfo, Transaction } from '../index.js';
import { enumLabel, setLabels } from '../index.js';
import { sanitize } from './sanitize.js';

/** A sample shows at most this many changes, columns per image, characters per cell, and bytes per binary cell. */
export const SAMPLE_CHANGES = 3;
export const SAMPLE_COLUMNS = 12;
export const CELL_WIDTH = 40;
const HEX_BYTES = 20;

export interface CellView {
  /** Safe to print: control characters are escaped. */
  text: string;
  /** The value for JSON output. BIGINT and DECIMAL stay strings. A Buffer is `{ hex, bytes }`. */
  json: unknown;
  truncated: boolean;
}

/** First `max` characters (code points), and whether text was cut. Cuts before building the result, so a big value is not copied. */
function cut(s: string, max = CELL_WIDTH): { text: string; truncated: boolean } {
  if (s.length <= max) return { text: s, truncated: false };
  const chars = [...s.slice(0, max * 2)];
  return { text: chars.slice(0, max).join(''), truncated: true };
}

const quoted = (c: { text: string; truncated: boolean }): string => `'${sanitize(c.text)}'${c.truncated ? '...' : ''}`;

/** Display only. The stored value, the plan and undo.sql never change. */
export function viewCell(v: CellValue, col: Pick<ColumnInfo, 'type' | 'dataType'> | undefined): CellView {
  if (v === null) return { text: 'NULL', json: null, truncated: false };
  const dataType = col?.dataType.toLowerCase();
  if (typeof v === 'number') {
    if (dataType === 'enum' && col) {
      if (v === 0) return { text: '0 (invalid value)', json: 0, truncated: false };
      const label = enumLabel(col.type, v);
      if (label !== undefined) {
        const c = cut(label);
        return { text: `${quoted(c)} (${v})`, json: { value: v, label: c.text }, truncated: c.truncated };
      }
    }
    return { text: Object.is(v, -0) ? '-0' : String(v), json: v, truncated: false };
  }
  if (typeof v === 'string') {
    if (dataType === 'set' && col) {
      const labels = setLabels(col.type, v);
      if (labels !== undefined) {
        const cuts = labels.map((l) => cut(l));
        const joined = cut(cuts.map((c) => c.text).join(','));
        return { text: `${quoted(joined)} (${v})`, json: { value: v, labels: cuts.map((c) => c.text) }, truncated: joined.truncated || cuts.some((c) => c.truncated) };
      }
    }
    const c = cut(v);
    return { text: quoted(c), json: c.text, truncated: c.truncated };
  }
  const head = v.subarray(0, HEX_BYTES).toString('hex');
  const more = v.length > HEX_BYTES;
  return { text: `0x${head}${more ? '...' : ''} (${v.length} bytes)`, json: { hex: head, bytes: v.length }, truncated: more };
}

export interface ImageView {
  columns: Array<{ name: string; cell: CellView }>;
  /** Columns left out of the sample. */
  omittedColumns: number;
}

export interface ChangeView {
  schema: string;
  table: string;
  op: RowChange['op'];
  before: ImageView | null;
  after: ImageView | null;
}

export interface TransactionView {
  number: number;
  id: string;
  time: string;
  counts: Transaction['counts'];
  sample: ChangeView[];
  totalChanges: number;
  warnings: string[];
  clientText?: { text: string; truncated: boolean };
}

const same = (a: CellValue | undefined, b: CellValue | undefined): boolean =>
  Buffer.isBuffer(a) && Buffer.isBuffer(b) ? a.equals(b) : a === b;

function image(row: Row | null, order: string[], cols: Map<string, ColumnInfo>): ImageView | null {
  if (!row) return null;
  const shown = order.filter((n) => n in row).slice(0, SAMPLE_COLUMNS);
  return {
    columns: shown.map((name) => ({ name, cell: viewCell(row[name] as CellValue, cols.get(name)) })),
    omittedColumns: Object.keys(row).length - shown.length,
  };
}

function viewChange(ch: RowChange, tables: Map<string, TableInfo>): ChangeView {
  const info = tables.get(`${ch.schema}.${ch.table}`);
  const cols = new Map((info?.columns ?? []).map((c) => [c.name, c]));
  const names = Object.keys(ch.after ?? ch.before ?? {});
  // An update shows the columns that changed first.
  const changed = ch.op === 'update' && ch.before && ch.after ? names.filter((n) => !same(ch.before?.[n], ch.after?.[n])) : [];
  const order = [...changed, ...names.filter((n) => !changed.includes(n))];
  return { schema: ch.schema, table: ch.table, op: ch.op, before: image(ch.before, order, cols), after: image(ch.after, order, cols) };
}

/** Up to SAMPLE_CHANGES changes, taking turns between tables so every table of a transaction shows. */
function pickSample(changes: RowChange[]): RowChange[] {
  const byTable = new Map<string, RowChange[]>();
  for (const c of changes) byTable.set(`${c.schema}.${c.table}`, [...(byTable.get(`${c.schema}.${c.table}`) ?? []), c]);
  const queues = [...byTable.values()];
  const out: RowChange[] = [];
  for (let i = 0; out.length < SAMPLE_CHANGES && queues.some((q) => q.length > i); i++) {
    for (const q of queues) if (q[i] && out.length < SAMPLE_CHANGES) out.push(q[i] as RowChange);
  }
  return out;
}

export function viewTransactions(found: FindResult): TransactionView[] {
  const tables = new Map(found.tables.map((t) => [`${t.schema}.${t.table}`, t]));
  return found.transactions.map((t, i) => {
    const warnings: string[] = [];
    for (const u of t.unproven) warnings.push(`${u.schema}.${u.table}.${u.column}: ${u.reason}. Apply will refuse this change.`);
    if (t.sideEffects.triggers.length > 0) warnings.push(`triggers on these tables (${t.sideEffects.triggers.join(', ')}): their row changes may be missing from the log`);
    if (t.sideEffects.cascadingForeignKeys.length > 0) warnings.push(`cascading foreign keys (${t.sideEffects.cascadingForeignKeys.join(', ')}): their row changes may be missing from the log`);
    const text = t.clientText ? cut(t.clientText.text, 200) : undefined;
    return {
      number: i + 1,
      id: t.id,
      time: t.time,
      counts: t.counts,
      sample: pickSample(t.changes).map((c) => viewChange(c, tables)),
      totalChanges: t.changes.length,
      warnings,
      ...(text ? { clientText: text } : {}),
    };
  });
}

export const imageJson = (img: ImageView | null): unknown =>
  img === null
    ? null
    : {
        values: Object.fromEntries(img.columns.map((c) => [c.name, c.cell.json])),
        truncated: img.columns.filter((c) => c.cell.truncated).map((c) => c.name),
        omittedColumns: img.omittedColumns,
      };
