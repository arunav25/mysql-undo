import { describe, expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';
import { expectSame, findAndPlan, hostileSession, runSql, snapshotAll } from '../helpers/plan.js';

describe.each(servers)('MySQL $version: plan restores the snapshot', ({ uri }) => {
  it('INSERT, UPDATE, DELETE and mixed multi-table transactions', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.users (id INT PRIMARY KEY, name VARCHAR(20), n INT) ENGINE=InnoDB`);
      await admin.query(`CREATE TABLE ${db}.orders (id INT PRIMARY KEY, user_id INT) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.users VALUES (1,'a',1),(2,'b',2),(3,'c',3),(4,'d',4)`);
      await admin.query(`INSERT INTO ${db}.orders VALUES (1,1),(2,2)`);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();

      await admin.query(`INSERT INTO ${db}.users VALUES (5,'e',5),(6,'f',6)`);
      await admin.query(`UPDATE ${db}.users SET n = n + 100 WHERE id <= 3`);
      await admin.query(`DELETE FROM ${db}.users WHERE id = 4`);
      await admin.query('START TRANSACTION');
      await admin.query(`INSERT INTO ${db}.orders VALUES (3,5)`);
      await admin.query(`UPDATE ${db}.users SET id = 40, name = 'moved' WHERE id = 5`);
      await admin.query(`UPDATE ${db}.users SET n = 7 WHERE id = 40`);
      await admin.query(`DELETE FROM ${db}.orders WHERE id = 1`);
      await admin.query('COMMIT');

      const { plan } = await findAndPlan(env, 'users', since);
      expect(plan.refusals).toEqual([]);
      expect(plan.conflicts).toEqual([]);
      expect(plan.applicable).toBe(true);
      await runSql(env, plan.sql, hostileSession);
      expectSame(before, await snapshotAll(env));
    });
  });

  it('collapses repeated changes to the first before-image, and drops insert-then-delete', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,1),(2,2),(3,3)`);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      for (const v of [10, 20, 30]) await admin.query(`UPDATE ${db}.t SET v = ${v} WHERE id = 1`);
      await admin.query(`INSERT INTO ${db}.t VALUES (9,9)`);
      await admin.query(`DELETE FROM ${db}.t WHERE id = 9`);
      await admin.query(`DELETE FROM ${db}.t WHERE id = 2`);
      await admin.query(`INSERT INTO ${db}.t VALUES (2,22)`);
      await admin.query(`UPDATE ${db}.t SET v = 4 WHERE id = 3`);
      await admin.query(`UPDATE ${db}.t SET v = 3 WHERE id = 3`); // no net change

      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.operations.map((o) => o.kind).sort()).toEqual(['update', 'update']);
      expect(plan.stats.skipped).toEqual({ unchanged: 1, insertedThenDeleted: 1 });
      await runSql(env, plan.sql);
      expectSame(before, await snapshotAll(env));
    });
  });

  it('reverses a changed primary key, a chain of changes and a composite key', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
      await admin.query(`CREATE TABLE ${db}.c (a INT, b VARCHAR(5), v INT, PRIMARY KEY (b, a)) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,1),(2,2)`);
      await admin.query(`INSERT INTO ${db}.c VALUES (1,'x',1),(2,'y',2)`);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      await admin.query('START TRANSACTION');
      await admin.query(`UPDATE ${db}.t SET id = 10 WHERE id = 1`);
      await admin.query(`UPDATE ${db}.t SET id = 11, v = 5 WHERE id = 10`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,99)`); // a new row takes the old key
      await admin.query(`UPDATE ${db}.c SET a = 5, b = 'z' WHERE a = 1`);
      await admin.query('COMMIT');
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.refusals).toEqual([]);
      expect(plan.conflicts).toEqual([]);
      await runSql(env, plan.sql);
      expectSame(before, await snapshotAll(env));
    });
  });
});
