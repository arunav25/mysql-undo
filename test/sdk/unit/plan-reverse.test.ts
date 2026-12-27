import { describe, expect, it } from 'vitest';
import { orderOps } from '../../../src/plan/order.js';
import { reverseChanges } from '../../../src/plan/reverse.js';
import type { ColumnInfo, Row, TableInfo, Transaction } from '../../../src/types.js';

const col = (name: string, nullable = false): ColumnInfo => ({ name, type: 'int', dataType: 'int', charset: null, nullable, generated: false, exactness: 'exact' });
const info: TableInfo = {
  schema: 's', table: 't', engine: 'InnoDB', columns: [col('id'), col('u'), col('v', true)], primaryKey: ['id'],
  fingerprint: 'f', uniqueKeys: [{ name: 'PRIMARY', columns: ['id'], nullable: false, prefix: false, expression: false }, { name: 'uu', columns: ['u'], nullable: false, prefix: false, expression: false }],
};
const infos = new Map([['s.t', info]]);
type Ev = ['i', Row] | ['d', Row] | ['u', Row, Row];
const tx = (events: Ev[], id = 'f.1:1-2'): Transaction =>
  ({
    id, time: '', start: { file: 'f', position: 1 }, end: { file: 'f', position: 2 }, counts: [], unproven: [], sideEffects: { triggers: [], cascadingForeignKeys: [] },
    changes: events.map((e) => ({ schema: 's', table: 't', op: e[0] === 'i' ? 'insert' : e[0] === 'd' ? 'delete' : 'update', before: e[0] === 'i' ? null : e[1], after: e[0] === 'd' ? null : e[0] === 'i' ? e[1] : e[2] })),
  }) as Transaction;
const r = (id: number, u: number, v: number | null = 0): Row => ({ id, u, v });
const run = (events: Ev[]) => reverseChanges([tx(events)], infos);

describe('net effect', () => {
  it('collapses repeated updates to the first before-image', () => {
    const { ops } = run([['u', r(1, 1, 1), r(1, 1, 2)], ['u', r(1, 1, 2), r(1, 1, 3)]]);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({ kind: 'update', target: r(1, 1, 1), expect: r(1, 1, 3) });
  });

  it('drops insert then delete, and an update that returns to the start', () => {
    const a = run([['i', r(1, 1)], ['d', r(1, 1)]]);
    expect(a.ops).toEqual([]);
    expect(a.skipped.insertedThenDeleted).toBe(1);
    const b = run([['u', r(1, 1, 1), r(1, 1, 2)], ['u', r(1, 1, 2), r(1, 1, 1)]]);
    expect(b.ops).toEqual([]);
    expect(b.skipped.unchanged).toBe(1);
  });

  it('joins delete and insert of the same key into one update', () => {
    const { ops } = run([['d', r(1, 1, 1)], ['i', r(1, 1, 2)]]);
    expect(ops).toMatchObject([{ kind: 'update', target: r(1, 1, 1), expect: r(1, 1, 2) }]);
  });

  it('follows a key through a chain of changes, and keeps a new row with the old key apart', () => {
    const { ops } = run([['u', r(1, 1), r(10, 1)], ['u', r(10, 1), r(11, 1)], ['i', r(1, 2)]]);
    expect(ops).toHaveLength(2);
    expect(ops.find((o) => o.kind === 'update')).toMatchObject({ target: r(1, 1), expect: r(11, 1), key: { id: 11 } });
    expect(ops.find((o) => o.kind === 'delete')).toMatchObject({ expect: r(1, 2) });
  });

  it('puts the newest event first, and a freed value before the row that needs it', () => {
    const { ops } = run([['u', r(2, 2), r(2, 3)], ['u', r(1, 1), r(1, 2)]]);
    // Undoing row 2 needs u=2, which row 1 holds until row 1 is undone.
    const ordered = orderOps(ops, infos);
    expect(ordered?.map((o) => (o.target as Row).id)).toEqual([1, 2]);
  });

  it('detects a swap', () => {
    const { ops } = run([['u', r(1, 1), r(1, 100)], ['u', r(2, 2), r(2, 1)], ['u', r(1, 100), r(1, 2)]]);
    expect(orderOps(ops, infos)).toBeNull();
  });
});

describe('property: undoing reaches the first state', () => {
  const seed = Number(process.env.PLAN_SEED ?? Math.floor(Math.random() * 2 ** 31));
  it(`500 random sequences (PLAN_SEED=${seed})`, () => {
    let s = seed;
    const rnd = (n: number) => {
      s = (Math.imul(s, 1103515245) + 12345) & 0x7fffffff;
      return s % n;
    };
    for (let run_ = 0; run_ < 500; run_++) {
      const initial = new Map<number, Row>();
      for (let id = 1; id <= 6; id++) if (rnd(2)) initial.set(id, r(id, id, rnd(5)));
      const state = new Map(initial);
      const events: Ev[] = [];
      for (let n = 1 + rnd(12); n > 0; n--) {
        const id = 1 + rnd(6);
        const cur = state.get(id);
        if (!cur) {
          const row = r(id, id, rnd(5));
          state.set(id, row);
          events.push(['i', row]);
        } else if (rnd(3) === 0) {
          state.delete(id);
          events.push(['d', cur]);
        } else {
          const next = r(id, id, rnd(5));
          state.set(id, next);
          if (next.v !== cur.v) events.push(['u', cur, next]);
        }
      }
      const { ops } = run(events);
      const ordered = orderOps(ops, infos) as NonNullable<ReturnType<typeof orderOps>>;
      const model = new Map(state);
      for (const op of ordered) {
        const id = Number((op.expect ?? op.target)?.id);
        if (op.kind === 'delete') {
          expect(model.get(id), `seed ${seed}`).toEqual(op.expect);
          model.delete(id);
        } else if (op.kind === 'insert') {
          expect(model.has(id), `seed ${seed}`).toBe(false);
          model.set(id, op.target as Row);
        } else {
          expect(model.get(id), `seed ${seed}`).toEqual(op.expect);
          model.set(id, op.target as Row);
        }
      }
      expect([...model].sort(), `seed ${seed}`).toEqual([...initial].sort());
    }
  });
});
