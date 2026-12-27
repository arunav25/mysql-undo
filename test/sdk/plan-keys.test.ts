import { describe, expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';
import { allCommented, expectSame, findAndPlan, runSql, snapshotAll, statementLines } from '../helpers/plan.js';

describe.each(servers)('MySQL $version: keys and generated columns', ({ uri }) => {
  it('gives a preview and marks a keyless table not applicable', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (a INT, b VARCHAR(5)) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,'x'),(1,'x')`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET b = 'y'`);
      await admin.query(`DELETE FROM ${db}.t`);
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.applicable).toBe(false);
      expect(plan.refusals).toMatchObject([{ code: 'no-usable-key', schema: db, table: 't' }]);
      expect(plan.operations.length).toBe(4);
      expect(allCommented(plan.sql)).toBe(true);
      expect(plan.sql).toContain('-- INSERT INTO');
      const snap = await snapshotAll(env);
      await runSql(env, plan.sql);
      expectSame(snap, await snapshotAll(env));
    });
  });

  it('does not accept a nullable unique index or a float key', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.n (a INT NULL, v INT, UNIQUE KEY (a)) ENGINE=InnoDB`);
      await admin.query(`CREATE TABLE ${db}.f (a DOUBLE NOT NULL, v INT, PRIMARY KEY (a)) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.n VALUES (1,1)`);
      await admin.query(`INSERT INTO ${db}.f VALUES (1.5,1)`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.n SET v = 2`);
      await admin.query(`UPDATE ${db}.f SET v = 2`);
      for (const t of ['n', 'f']) {
        const { plan } = await findAndPlan(env, t, since);
        expect(plan.refusals.map((r) => r.code)).toEqual(['no-usable-key']);
      }
    });
  });

  it('uses a unique NOT NULL index when there is no primary key', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (u INT NOT NULL, v INT, UNIQUE KEY (u)) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,1),(2,2)`);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET v = v + 5, u = u + 10`);
      await admin.query(`DELETE FROM ${db}.t WHERE u = 12`);
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.applicable).toBe(true);
      expect(plan.source.tables[0]?.keyColumns).toEqual(['u']);
      await runSql(env, plan.sql);
      expectSame(before, await snapshotAll(env));
    });
  });

  it('refuses a prefix unique index it would write to', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, s VARCHAR(30), UNIQUE KEY us (s(5))) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,'abcdefg')`);
      const since = await env.cleanWindow();
      await admin.query(`DELETE FROM ${db}.t`);
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.refusals.map((r) => r.code)).toEqual(['unprovable-unique-index']);
      expect(plan.applicable).toBe(false);
    });
  });

  it('never writes generated columns and restores exactly', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(
        `CREATE TABLE ${db}.t (id INT PRIMARY KEY, a INT, b INT, vsum INT GENERATED ALWAYS AS (a + b) VIRTUAL, ssum INT GENERATED ALWAYS AS (a * b) STORED) ENGINE=InnoDB`,
      );
      await admin.query(`INSERT INTO ${db}.t (id, a, b) VALUES (1,2,3),(2,4,5)`);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET a = 10 WHERE id = 1`);
      await admin.query(`DELETE FROM ${db}.t WHERE id = 2`);
      await admin.query(`INSERT INTO ${db}.t (id, a, b) VALUES (3,1,1)`);
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.applicable).toBe(true);
      expect(plan.sql).not.toMatch(/vsum|ssum/);
      expect(statementLines(plan.sql).length).toBeGreaterThan(5);
      await runSql(env, plan.sql);
      expectSame(before, await snapshotAll(env));
    });
  });

  it('refuses text keys that are equal for the server but different in bytes', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (k VARCHAR(5) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci PRIMARY KEY, v INT) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES ('a',1)`);
      const since = await env.cleanWindow();
      await admin.query('START TRANSACTION');
      await admin.query(`DELETE FROM ${db}.t WHERE k = 'a'`);
      await admin.query(`INSERT INTO ${db}.t VALUES ('A',2)`);
      await admin.query('COMMIT');
      const { plan } = await findAndPlan(env, 't', since);
      // Net effect: delete the row 'A', insert the row 'a'. The server sees both as one key, so row identity is not provable: the plan reports a conflict.
      expect(plan.applicable).toBe(false);
      expect(plan.conflicts.map((c) => c.kind)).toEqual(['key-taken']);
    });
  });
});
