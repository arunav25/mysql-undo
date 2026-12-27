import mysql from 'mysql2/promise';
import type { RowDataPacket } from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { sleep, withDb, type Env } from '../helpers/sdk.js';
import { expectSame, findAndPlan, runSql, snapshotAll } from '../helpers/plan.js';

const isWrite = (l: string) => /^(INSERT|UPDATE|DELETE) /.test(l);
const open = (env: Env) => mysql.createConnection({ uri: env.dbUri, charset: 'utf8mb4' });
const scriptLines = (sql: string) => sql.split('\n').filter((l) => l !== '' && !l.startsWith('-- '));

interface Run {
  /** Called before the line is sent. `n` is the index of the undo statement, or -1 for any other line. */
  before?: (n: number, conn: mysql.Connection) => Promise<mysql.Connection | void>;
  /** Called after the line was sent (errors ignored). May return a replacement connection, like a client that reconnects. */
  after?: (n: number, conn: mysql.Connection) => Promise<mysql.Connection | void>;
  /** Extra lines sent right after START TRANSACTION. */
  inject?: string[];
}

/** Sends every line separately and ignores errors, like `mysql --force`. */
async function runIgnoringErrors(env: Env, sql: string, hooks: Run): Promise<void> {
  let conn = await open(env);
  let n = -1;
  try {
    for (const line of scriptLines(sql)) {
      const idx = isWrite(line) ? ++n : -1;
      conn = (await hooks.before?.(idx, conn)) ?? conn;
      await conn.query(line).catch(() => undefined);
      conn = (await hooks.after?.(idx, conn)) ?? conn;
      if (line === 'START TRANSACTION;') for (const x of hooks.inject ?? []) await conn.query(x);
    }
  } finally {
    await conn.end().catch(() => undefined);
  }
}

const setup = async (env: Env) => {
  await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY, v INT, s VARCHAR(20)) ENGINE=InnoDB`);
  const rows = [1, 2, 3, 100].map((i) => `(${i}, ${i}, 'row${i}')`);
  for (let i = 101; i < 160; i++) rows.push(`(${i}, ${i}, 'filler')`);
  await env.admin.query(`INSERT INTO ${env.db}.t VALUES ${rows.join(',')}`);
};

/** A plan of a DELETE, an UPDATE and an INSERT. */
async function mixedPlan(env: Env) {
  await setup(env);
  const original = await snapshotAll(env);
  const since = await env.cleanWindow();
  await env.admin.query(`DELETE FROM ${env.db}.t WHERE id = 1`);
  await env.admin.query(`UPDATE ${env.db}.t SET v = 50 WHERE id = 2`);
  await env.admin.query(`INSERT INTO ${env.db}.t VALUES (4, 4, 'new')`);
  const { plan } = await findAndPlan(env, 't', since);
  expect(plan.applicable).toBe(true);
  expect(scriptLines(plan.sql).filter(isWrite)).toHaveLength(3);
  return { plan, original };
}

/** Waits until the connection with this thread id is blocked on a row lock. Reads performance_schema, which is not cached. */
const lockWait = async (env: Env, id: number) => {
  for (let i = 0; i < 200; i++) {
    const [r] = await env.admin.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS c FROM performance_schema.data_lock_waits w
         JOIN performance_schema.threads t ON t.THREAD_ID = w.REQUESTING_THREAD_ID
        WHERE t.PROCESSLIST_ID = ?`,
      [id],
    );
    if (Number(r[0]?.c) > 0) return;
    await sleep(50);
  }
  throw new Error('the helper connection never waited');
};

describe.each(servers)('MySQL $version: undo.sql when the server ends the transaction midway', ({ uri }) => {
  it('restores exactly in a normal run', async () => {
    await withDb(uri, async (env) => {
      const { plan, original } = await mixedPlan(env);
      await runSql(env, plan.sql);
      expectSame(original, await snapshotAll(env));
    });
  });

  it.each([0, 1, 2])('changes nothing after a real deadlock in statement %i', async (k) => {
    await withDb(uri, async (env) => {
      const { plan } = await mixedPlan(env);
      const key = plan.operations[k]?.key.id;
      const before = await snapshotAll(env);
      const helper = await open(env);
      let pending: Promise<unknown> = Promise.resolve();
      try {
        await runIgnoringErrors(env, plan.sql, {
          // The undo session holds a lock on row 100. The helper is heavier, so the undo session is the victim.
          // FORCE INDEX keeps the helper's scan to rows 101 and up: a full scan would also lock row 100 and could hang on a stale estimate.
          inject: ['SELECT id FROM t WHERE id = 100 FOR UPDATE;'],
          before: async (n) => {
            if (n !== k) return;
            await helper.query('START TRANSACTION');
            await helper.query('UPDATE t FORCE INDEX (PRIMARY) SET v = v + 1 WHERE id BETWEEN 101 AND 159');
            await helper.query('SELECT id FROM t WHERE id = ? FOR UPDATE', [key]);
            pending = helper.query('UPDATE t SET v = v WHERE id = 100').catch(() => undefined);
            await lockWait(env, helper.threadId);
          },
        });
        await pending;
      } finally {
        await helper.query('ROLLBACK').catch(() => undefined);
        await helper.end().catch(() => undefined);
      }
      expectSame(before, await snapshotAll(env));
    });
  });

  it.each([0, 1, 2])('changes nothing when the connection dies after statement %i and the rest runs on a new one', async (k) => {
    await withDb(uri, async (env) => {
      const { plan } = await mixedPlan(env);
      const before = await snapshotAll(env);
      await runIgnoringErrors(env, plan.sql, {
        after: async (n, conn) => {
          if (n !== k) return;
          await env.admin.query('KILL CONNECTION ?', [conn.threadId]);
          await sleep(200);
          await conn.end().catch(() => undefined);
          return open(env); // the client reconnects: a new session, autocommit on, no variables
        },
      });
      expectSame(before, await snapshotAll(env));
    });
  });

  it.each([0, 1, 2])('changes nothing after a lock wait timeout in statement %i', async (k) => {
    await withDb(uri, async (env) => {
      const { plan } = await mixedPlan(env);
      const key = plan.operations[k]?.key.id;
      const before = await snapshotAll(env);
      const helper = await open(env);
      try {
        await runIgnoringErrors(env, plan.sql, {
          inject: ['SET SESSION innodb_lock_wait_timeout = 1;'],
          before: async (n) => {
            if (n !== k) return;
            await helper.query('START TRANSACTION');
            await helper.query('SELECT id FROM t WHERE id = ? FOR UPDATE', [key]);
          },
        });
      } finally {
        await helper.query('ROLLBACK').catch(() => undefined);
        await helper.end().catch(() => undefined);
      }
      expectSame(before, await snapshotAll(env));
    });
  });
});
