import { describe, expect, it } from 'vitest';
import mysql from 'mysql2/promise';
import { ApplyFailedError } from '../../src/index.js';
import { matchedRows } from '../../src/apply/write.js';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';
import { expectSame, snapshotAll } from '../helpers/plan.js';
import { scenario, withHooks } from '../helpers/apply.js';

describe('matchedRows', () => {
  it('uses the "Rows matched" figure for UPDATE, so an unchanged row still counts', () => {
    expect(matchedRows('update', { affectedRows: 1, info: 'Rows matched: 1  Changed: 0  Warnings: 0' })).toBe(1);
    expect(matchedRows('update', { affectedRows: 0, info: 'Rows matched: 0  Changed: 0  Warnings: 0' })).toBe(0);
    expect(matchedRows('update', { affectedRows: 2, info: 'Rows matched: 2  Changed: 1  Warnings: 0' })).toBe(2);
  });
  it('fails closed when the figure is missing or disagrees with affectedRows (found-rows flag off)', () => {
    expect(matchedRows('update', { affectedRows: 1, info: '' })).toBeNull();
    expect(matchedRows('update', { affectedRows: 0, info: 'Rows matched: 1  Changed: 0  Warnings: 0' })).toBeNull();
  });
  it('uses affectedRows for INSERT and DELETE', () => {
    expect(matchedRows('insert', { affectedRows: 1, info: '' })).toBe(1);
    expect(matchedRows('delete', { affectedRows: 0, info: '' })).toBe(0);
  });
});

describe.each(servers)('MySQL $version: affected-row checks', ({ uri }) => {
  it('an update that leaves the row unchanged counts as one matched row and commits', async () => {
    await withDb(uri, async (env) => {
      const matched: number[] = [];
      const hooks = {
        afterStatement: (_i: number, m: number) => void matched.push(m),
        // Hand-built operation: the target equals the current row, so the server reports Changed: 0.
        mutatePlan: (p: import('../../src/index.js').Plan) => ({
          ...p,
          operations: p.operations.map((o) => (o.kind === 'update' && o.table === 'b' ? { ...o, target: o.expect } : o)),
        }),
      };
      await withHooks(env, hooks, async (undo) => {
        const s = await scenario(env, undo);
        const res = await s.plan.apply();
        expect(res.status).toBe('committed');
        expect(matched.every((m) => m === 1)).toBe(true);
        expect(matched.length).toBe(s.plan.operations.length);
        const [rows] = await env.admin.query<mysql.RowDataPacket[]>(`SELECT v FROM ${env.db}.b WHERE id = 1`);
        expect(Number(rows[0]?.v)).toBe(99);
      });
    });
  });

  it('a collation-equal update (same value to the server, other bytes) counts as one matched row', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, s VARCHAR(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1, 'e')`);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET s = 'É'`);
      const undo = env.undo();
      const plan = await undo.plan(await undo.find({ table: 't', since }));
      expect(plan.applicable).toBe(true);
      await plan.apply();
      expectSame(before, await snapshotAll(env));
    });
  });

  for (const wrong of [0, 2]) {
    it(`a statement that reports ${wrong} matched rows rolls everything back`, async () => {
      await withDb(uri, async (env) => {
        await withHooks(env, { afterStatement: (i) => (i === 3 ? wrong : undefined) }, async (undo) => {
          const s = await scenario(env, undo);
          const damaged = await snapshotAll(env);
          const err = await s.plan.apply().then(() => undefined, (e: unknown) => e);
          expect(err).toBeInstanceOf(ApplyFailedError);
          expect((err as ApplyFailedError).message).toMatch(new RegExp(`matched ${wrong} rows, expected 1`));
          expectSame(damaged, await snapshotAll(env));
        });
      });
    });
  }
});
