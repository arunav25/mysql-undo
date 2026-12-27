import { describe, expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { withDb, type Env } from '../helpers/sdk.js';
import { allCommented, expectSame, findAndPlan, findThenPlan, runSql, snapshotAll, statementLines } from '../helpers/plan.js';

const setup = async (env: Env, extra = '') => {
  await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY, name VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci, v INT, d DECIMAL(5,2) ${extra}) ENGINE=InnoDB`);
  await env.admin.query(`INSERT INTO ${env.db}.t VALUES (1,'a',1,1.50),(2,'b',2,2.50),(3,'c',3,3.50)`);
};

describe.each(servers)('MySQL $version: conflicts', ({ uri }) => {
  it('reports value-changed with table, key and columns, and writes nothing', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await setup(env);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET v = 10 WHERE id IN (1, 2)`);
      const again = await findThenPlan(env, 't', since, async () => {
        await admin.query(`UPDATE ${db}.t SET v = 99, d = 9.99 WHERE id = 2`);
      });
      expect(again.plan.conflicts).toHaveLength(1);
      expect(again.plan.conflicts[0]).toMatchObject({ kind: 'value-changed', schema: db, table: 't', key: { id: 2 }, columns: ['v', 'd'] });
      expect(again.plan.applicable).toBe(false);
      expect(allCommented(again.plan.sql)).toBe(true);
      const snap = await snapshotAll(env);
      await runSql(env, again.plan.sql);
      expectSame(snap, await snapshotAll(env));
    });
  });

  it('treats a case-only or accent-only change as a change, and NULL differs from empty text', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await setup(env);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET name = 'x' WHERE id IN (1, 2, 3)`);
      await admin.query(`UPDATE ${db}.t SET name = 'X' WHERE id = 1`);
      await admin.query(`UPDATE ${db}.t SET name = 'é' WHERE id = 2`);
      await admin.query(`UPDATE ${db}.t SET name = NULL WHERE id = 3`);
      const { plan } = await findThenPlan(env, 't', since, async () => {
        await admin.query(`UPDATE ${db}.t SET name = 'x' WHERE id = 1`); // the after-image is 'X'
        await admin.query(`UPDATE ${db}.t SET name = 'e' WHERE id = 2`);
        await admin.query(`UPDATE ${db}.t SET name = '' WHERE id = 3`);
      });
      expect(plan.conflicts.map((c) => [c.kind, c.key.id, c.columns]).sort((a, b) => Number(a[1]) - Number(b[1]))).toEqual([
        ['value-changed', 1, ['name']],
        ['value-changed', 2, ['name']],
        ['value-changed', 3, ['name']],
      ]);
    });
  });

  it('reports row-missing', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await setup(env);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET v = 10 WHERE id = 1`);
      await admin.query(`INSERT INTO ${db}.t VALUES (7,'s',7,7)`);
      await admin.query(`DELETE FROM ${db}.t WHERE id IN (1, 7)`);
      await admin.query(`INSERT INTO ${db}.t VALUES (8,'t',8,8)`);
      const { plan } = await findThenPlan(env, 't', since, async () => {
        await admin.query(`DELETE FROM ${db}.t WHERE id = 8`);
      });
      expect(plan.conflicts.map((c) => [c.kind, c.schema, c.table, c.key])).toEqual([['row-missing', db, 't', { id: 8 }]]);
      expect(plan.applicable).toBe(false);
      expect(statementLines(plan.sql)).toEqual([]);
    });
  });

  it('reports key-taken for a deleted primary key, a unique index and an update reversal', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, email VARCHAR(20) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL, UNIQUE KEY ue (email)) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,'a'),(2,'b'),(3,'c')`);
      const since = await env.cleanWindow();
      await admin.query(`DELETE FROM ${db}.t WHERE id = 1`);
      await admin.query(`DELETE FROM ${db}.t WHERE id = 2`);
      await admin.query(`UPDATE ${db}.t SET email = 'cc' WHERE id = 3`);
      const { plan } = await findThenPlan(env, 't', since, async () => {
        await admin.query(`INSERT INTO ${db}.t VALUES (1,'zz')`); // takes the primary key of row 1
        await admin.query(`INSERT INTO ${db}.t VALUES (9,'B')`); // takes row 2's email, case differs
        await admin.query(`INSERT INTO ${db}.t VALUES (10,'c')`); // takes row 3's old email
      });
      const kinds = plan.conflicts.map((c) => [c.kind, c.key.id, c.index].join('/')).sort();
      expect(kinds).toEqual(['key-taken/1/PRIMARY', 'key-taken/2/ue', 'key-taken/3/ue']);
      expect(plan.conflicts.every((c) => c.schema === db && c.table === 't')).toBe(true);
      expect(plan.applicable).toBe(false);
    });
  });

  it('accepts a chain where one operation frees the value another needs', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, u INT NOT NULL, UNIQUE KEY uu (u)) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,1),(2,2)`);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET u = 3 WHERE id = 2`);
      await admin.query(`UPDATE ${db}.t SET u = 2 WHERE id = 1`);
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.refusals).toEqual([]);
      expect(plan.conflicts).toEqual([]);
      await runSql(env, plan.sql);
      expectSame(before, await snapshotAll(env));
    });
  });

  it('refuses a swap of unique values', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, u INT NOT NULL, UNIQUE KEY uu (u)) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,1),(2,2)`);
      const since = await env.cleanWindow();
      await admin.query('START TRANSACTION');
      await admin.query(`UPDATE ${db}.t SET u = 100 WHERE id = 1`);
      await admin.query(`UPDATE ${db}.t SET u = 1 WHERE id = 2`);
      await admin.query(`UPDATE ${db}.t SET u = 2 WHERE id = 1`);
      await admin.query('COMMIT');
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.refusals.map((r) => r.code)).toEqual(['unorderable-key-change']);
      expect(plan.applicable).toBe(false);
      expect(allCommented(plan.sql)).toBe(true);
    });
  });
});
