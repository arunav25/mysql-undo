import mysql from 'mysql2/promise';
import type { RowDataPacket } from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { withDb, type Env } from '../helpers/sdk.js';
import { expectSame, findAndPlan, runSql, snapshotAll, statementLines } from '../helpers/plan.js';

/** Sends every line separately and ignores errors, like `mysql --force` or `source` at the interactive prompt. */
async function runForce(env: Env, sql: string): Promise<{ inTransaction: number; autocommit: number }> {
  const c = await mysql.createConnection({ uri: env.dbUri, charset: 'utf8mb4' });
  try {
    for (const line of sql.split('\n')) {
      if (line === '' || line.startsWith('-- ')) continue;
      await c.query(line).catch(() => undefined);
    }
    const [r] = await c.query<RowDataPacket[]>('SELECT (SELECT COUNT(*) FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id = CONNECTION_ID()) AS t, @@autocommit AS a');
    return { inTransaction: Number(r[0]?.t), autocommit: Number(r[0]?.a) };
  } finally {
    await c.end();
  }
}

const setup = async (env: Env) => {
  await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
  await env.admin.query(`INSERT INTO ${env.db}.t VALUES (1,1),(2,2),(3,3)`);
};

describe.each(servers)('MySQL $version: undo.sql run by a client that continues after errors', ({ uri }) => {
  it('restores exactly in a normal run', async () => {
    await withDb(uri, async (env) => {
      await setup(env);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      await env.admin.query(`UPDATE ${env.db}.t SET v = v + 10`);
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.applicable).toBe(true);
      await runSql(env, plan.sql);
      expectSame(before, await snapshotAll(env));
    });
  });

  it.each([0, 1, 2])('changes nothing when row %i was edited after the plan was made', async (edited) => {
    await withDb(uri, async (env) => {
      await setup(env);
      const since = await env.cleanWindow();
      await env.admin.query(`UPDATE ${env.db}.t SET v = v + 10`);
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.applicable).toBe(true);
      const key = plan.operations[edited]?.key.id;
      await env.admin.query(`UPDATE ${env.db}.t SET v = 99 WHERE id = ?`, [key]);
      const now = await snapshotAll(env);
      const state = await runForce(env, plan.sql);
      expectSame(now, await snapshotAll(env));
      expect(state).toEqual({ inTransaction: 0, autocommit: 1 });
      await expect(runSql(env, plan.sql)).rejects.toThrow();
      expectSame(now, await snapshotAll(env));
    });
  });

  it('changes nothing when a statement itself fails', async () => {
    await withDb(uri, async (env) => {
      await setup(env);
      const since = await env.cleanWindow();
      await env.admin.query(`DELETE FROM ${env.db}.t`);
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.applicable).toBe(true);
      await env.admin.query(`INSERT INTO ${env.db}.t VALUES (2, 50)`); // a duplicate key for the middle insert
      const now = await snapshotAll(env);
      const state = await runForce(env, plan.sql);
      expectSame(now, await snapshotAll(env));
      expect(state).toEqual({ inTransaction: 0, autocommit: 1 });
    });
  });

  it('changes nothing when the file runs twice, and the first run still restores', async () => {
    await withDb(uri, async (env) => {
      await setup(env);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      await env.admin.query(`DELETE FROM ${env.db}.t WHERE id IN (1, 3)`);
      await env.admin.query(`UPDATE ${env.db}.t SET v = 7`);
      const { plan } = await findAndPlan(env, 't', since);
      await runForce(env, plan.sql);
      expectSame(before, await snapshotAll(env));
      const state = await runForce(env, plan.sql);
      expectSame(before, await snapshotAll(env));
      expect(state).toEqual({ inTransaction: 0, autocommit: 1 });
    });
  });

  it('warns when the plan covers only part of a transaction', async () => {
    await withDb(uri, async (env) => {
      await setup(env);
      const since = await env.cleanWindow();
      await env.admin.query(`UPDATE ${env.db}.t SET v = v + 10`);
      const { plan, found } = await findAndPlan(env, 't', since, (f) => ({
        ...f,
        transactions: f.transactions.map((t) => ({ ...t, changes: t.changes.slice(0, 1) })),
      }));
      expect(found.transactions[0]?.changes.length).toBe(3);
      expect(plan.warnings.map((w) => w.code)).toContain('partial-transaction');
      expect(statementLines(plan.sql).length).toBeGreaterThan(0);
    });
  });
});
