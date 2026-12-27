import type { TableInfo } from '../types.js';
import { isCheckable, tupleString } from './keys.js';
import type { DraftOp } from './reverse.js';

/** Unique-index tuples an operation needs free, and tuples it frees. */
export function tuplesOf(op: DraftOp, info: TableInfo): { needs: string[]; releases: string[] } {
  const needs: string[] = [];
  const releases: string[] = [];
  const name = `${op.schema}.${op.table}`;
  for (const k of info.uniqueKeys ?? []) {
    if (!isCheckable(k)) continue;
    const t = op.target ? tupleString(name, k, op.target) : null;
    const e = op.expect ? tupleString(name, k, op.expect) : null;
    if (t !== null && t !== e) needs.push(t);
    if (e !== null && e !== t) releases.push(e);
  }
  return { needs, releases };
}

/**
 * Newest event first. An operation that needs a unique value another operation frees runs after it.
 * Returns null when the dependencies form a cycle (rows exchanging unique values).
 */
export function orderOps(ops: DraftOp[], infos: ReadonlyMap<string, TableInfo>): DraftOp[] | null {
  const sorted = [...ops].sort((a, b) => b.lastIdx - a.lastIdx);
  const rank = new Map(sorted.map((o, i) => [o, i]));
  const releasers = new Map<string, DraftOp[]>();
  const tuples = sorted.map((o) => {
    const t = tuplesOf(o, infos.get(`${o.schema}.${o.table}`) as TableInfo);
    for (const r of t.releases) releasers.set(r, [...(releasers.get(r) ?? []), o]);
    return t;
  });
  const after = new Map<DraftOp, DraftOp[]>();
  const pending = new Map<DraftOp, number>();
  let edges = 0;
  sorted.forEach((o, i) => {
    const before = new Set<DraftOp>();
    for (const n of (tuples[i] as { needs: string[] }).needs) for (const b of releasers.get(n) ?? []) if (b !== o) before.add(b);
    pending.set(o, before.size);
    for (const b of before) after.set(b, [...(after.get(b) ?? []), o]);
    edges += before.size;
  });
  if (edges === 0) return sorted;

  const heap: number[] = [];
  const push = (n: number) => {
    heap.push(n);
    for (let i = heap.length - 1; i > 0; ) {
      const p = (i - 1) >> 1;
      if ((heap[p] as number) <= (heap[i] as number)) break;
      [heap[p], heap[i]] = [heap[i] as number, heap[p] as number];
      i = p;
    }
  };
  const pop = (): number => {
    const top = heap[0] as number;
    const last = heap.pop() as number;
    if (heap.length > 0) {
      heap[0] = last;
      for (let i = 0; ; ) {
        const l = 2 * i + 1;
        const r = l + 1;
        let m = i;
        if (l < heap.length && (heap[l] as number) < (heap[m] as number)) m = l;
        if (r < heap.length && (heap[r] as number) < (heap[m] as number)) m = r;
        if (m === i) break;
        [heap[m], heap[i]] = [heap[i] as number, heap[m] as number];
        i = m;
      }
    }
    return top;
  };
  for (const o of sorted) if (pending.get(o) === 0) push(rank.get(o) as number);
  const out: DraftOp[] = [];
  while (heap.length > 0) {
    const o = sorted[pop()] as DraftOp;
    out.push(o);
    for (const a of after.get(o) ?? []) {
      const n = (pending.get(a) as number) - 1;
      pending.set(a, n);
      if (n === 0) push(rank.get(a) as number);
    }
  }
  return out.length === sorted.length ? out : null;
}
