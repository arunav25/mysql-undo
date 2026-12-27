import type { Row, Transaction } from '../types.js';
import { chooseKey, keyOf, keyString } from './keys.js';
import { cellsEqual } from './literal.js';
import type { PlanStats } from './types.js';
import type { TableInfo } from '../types.js';

export interface DraftOp {
  kind: 'delete' | 'insert' | 'update';
  schema: string;
  table: string;
  keyColumns: string[];
  key: Row;
  target: Row | null;
  expect: Row | null;
  transactions: string[];
  /** Index of the last event that touched the row. Orders operations in reverse event order. */
  lastIdx: number;
}

export interface ReverseResult {
  ops: DraftOp[];
  skipped: PlanStats['skipped'];
  /** Tables whose events were not consistent with their key. */
  inconsistent: Map<string, string>;
}

interface Track {
  first: Row | null;
  last: Row | null;
  lastIdx: number;
  txs: Set<string>;
}

const tkey = (schema: string, table: string) => `${schema}.${table}`;

/**
 * Net effect per row, then the reverse. A row changed several times ends at its first before-image.
 * Events are walked oldest first, so a key that is freed and used again is followed correctly.
 */
export function reverseChanges(transactions: readonly Transaction[], infos: ReadonlyMap<string, TableInfo>): ReverseResult {
  const skipped = { unchanged: 0, insertedThenDeleted: 0 };
  const inconsistent = new Map<string, string>();
  const tables = new Map<string, { info: TableInfo; keyCols: string[] | null; all: Track[]; live: Map<string, Track>; tomb: Map<string, Track> }>();
  const keyless: DraftOp[] = [];
  let idx = 0;

  for (const tx of transactions) {
    for (const ch of tx.changes) {
      idx += 1;
      const name = tkey(ch.schema, ch.table);
      const info = infos.get(name);
      if (!info || inconsistent.has(name)) continue;
      let st = tables.get(name);
      if (!st) {
        const k = chooseKey(info);
        st = { info, keyCols: k ? k.columns : null, all: [], live: new Map(), tomb: new Map() };
        tables.set(name, st);
      }
      if (!st.keyCols) {
        // Preview only: one operation per event, newest first (sorted below).
        const kind = ch.op === 'insert' ? 'delete' : ch.op === 'delete' ? 'insert' : 'update';
        keyless.push({
          kind, schema: ch.schema, table: ch.table, keyColumns: [], key: {},
          target: ch.op === 'insert' ? null : ch.before, expect: ch.op === 'delete' ? null : ch.after,
          transactions: [tx.id], lastIdx: idx,
        });
        continue;
      }
      const cols = st.keyCols;
      try {
        const bk = ch.before ? keyString(cols, ch.before) : null;
        const ak = ch.after ? keyString(cols, ch.after) : null;
        if (ch.op === 'insert' && ak !== null) {
          if (st.live.has(ak)) throw new Error('insert of a key that is already live');
          const t = st.tomb.get(ak) ?? { first: null, last: null, lastIdx: idx, txs: new Set<string>() };
          if (!st.tomb.delete(ak)) st.all.push(t);
          t.last = ch.after;
          t.lastIdx = idx;
          t.txs.add(tx.id);
          st.live.set(ak, t);
        } else if (ch.op === 'delete' && bk !== null) {
          let t = st.live.get(bk);
          if (!t) {
            t = { first: ch.before, last: null, lastIdx: idx, txs: new Set() };
            st.all.push(t);
          }
          st.live.delete(bk);
          t.last = null;
          t.lastIdx = idx;
          t.txs.add(tx.id);
          st.tomb.set(bk, t);
        } else if (ch.op === 'update' && bk !== null && ak !== null) {
          let t = st.live.get(bk);
          if (!t) {
            t = { first: ch.before, last: null, lastIdx: idx, txs: new Set() };
            st.all.push(t);
          }
          if (ak !== bk && st.live.has(ak)) throw new Error('update onto a key that is already live');
          st.live.delete(bk);
          st.tomb.delete(ak);
          t.last = ch.after;
          t.lastIdx = idx;
          t.txs.add(tx.id);
          st.live.set(ak, t);
        } else {
          throw new Error('change without the images its operation needs');
        }
      } catch (err) {
        inconsistent.set(name, (err as Error).message);
      }
    }
  }

  const ops: DraftOp[] = [];
  for (const [name, st] of tables) {
    if (!st.keyCols || inconsistent.has(name)) continue;
    const cols = st.keyCols;
    const writable = st.info.columns.filter((c) => !c.generated);
    for (const t of st.all) {
      const base = { schema: st.info.schema, table: st.info.table, keyColumns: cols, transactions: [...t.txs], lastIdx: t.lastIdx };
      if (t.first === null && t.last === null) {
        skipped.insertedThenDeleted += 1;
      } else if (t.first === null && t.last) {
        ops.push({ ...base, kind: 'delete', key: keyOf(cols, t.last), target: null, expect: t.last });
      } else if (t.first && t.last === null) {
        ops.push({ ...base, kind: 'insert', key: keyOf(cols, t.first), target: t.first, expect: null });
      } else if (t.first && t.last) {
        const first = t.first;
        const last = t.last;
        if (writable.every((c) => cellsEqual(first[c.name] ?? null, last[c.name] ?? null))) skipped.unchanged += 1;
        else ops.push({ ...base, kind: 'update', key: keyOf(cols, last), target: first, expect: last });
      }
    }
  }
  ops.push(...keyless);
  return { ops, skipped, inconsistent };
}
