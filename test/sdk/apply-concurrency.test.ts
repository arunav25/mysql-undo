import mysql from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { connect, sleep, withDb, type Env } from '../helpers/sdk.js';
import { expectSame, snapshotAll } from '../helpers/plan.js';
import { ApplyFailedError } from '../../src/index.js';
import { scenario, withHooks } from '../helpers/apply.js';

/** True while some statement waits for a lock: a row or gap lock (data_lock_waits) or a metadata lock. */
async function waiting(admin: mysql.Connection): Promise<boolean> {
  const [rows] = await admin.query<mysql.RowDataPacket[]>(
    `SELECT (SELECT COUNT(*) FROM performance_schema.data_lock_waits) + (SELECT COUNT(*) FROM information_schema.PROCESSLIST WHERE STATE LIKE 'Waiting for table metadata lock%') AS n`,
  );
  return Number(rows[0]?.n) > 0;
}
async function waitBlocked(admin: mysql.Connection): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await waiting(admin)) return;
    await sleep(50);
  }
  throw new Error('the second statement was never blocked');
}

/**
 * Runs apply and, once all locks are held, starts `statement` on a second connection. The statement must block until apply commits.
 * Returns what the second statement did, after apply returned.
 */
async function interleave(env: Env, uri: string, statement: string, isolation: string): Promise<{ error: { errno?: number } | null; blockedWhileApplying: boolean; applyError: unknown; damaged: Awaited<ReturnType<typeof snapshotAll>>; s: Awaited<ReturnType<typeof scenario>> }> {
  const other = await connect(uri);
  await other.query(`SET SESSION TRANSACTION ISOLATION LEVEL ${isolation}`);
  let second: Promise<{ errno?: number } | null> = Promise.resolve(null);
  let blocked = false;
  try {
    return await withHooks(
      env,
      {
        afterLock: async () => {
          second = other.query(statement.replaceAll('$db', env.db)).then(() => null, (e: { errno?: number }) => e);
          await waitBlocked(env.admin);
          blocked = true;
        },
      },
      async (undo) => {
        const s = await scenario(env, undo);
        const damaged = await snapshotAll(env);
        let applyError: unknown = null;
        try {
          await s.plan.apply();
        } catch (e) {
          applyError = e;
        }
        return { error: await second, blockedWhileApplying: blocked, applyError, damaged, s };
      },
    );
  } finally {
    await other.end().catch(() => undefined);
  }
}

/**
 * An INSERT into a gap that apply holds can end in two ways, and the test accepts both and checks each one strictly.
 * The INSERT first takes a shared gap lock for its duplicate check. That lock does not conflict with apply's gap lock, so it is granted.
 * Then the INSERT waits for its insert-intention lock behind apply's gap lock, while apply's own write into the same gap waits behind the INSERT's shared gap lock.
 * That is a real deadlock (1213). InnoDB picks the transaction with fewer undo entries as the victim:
 *  - the INSERT is the victim (usual): apply commits and the tables equal the snapshot;
 *  - apply is the victim: it throws ApplyFailedError and the tables equal the damaged state.
 * Without the deadlock the INSERT waits until apply commits and then fails with 1062. In no case does the INSERT succeed.
 */
async function expectInsertBlocked(env: Env, r: Awaited<ReturnType<typeof interleave>>): Promise<void> {
  expect(r.blockedWhileApplying).toBe(true);
  expect([1062, 1213]).toContain(r.error?.errno);
  if (r.applyError === null) {
    expectSame(r.s.before, await snapshotAll(env));
  } else {
    expect(r.applyError).toBeInstanceOf(ApplyFailedError);
    expect(r.error?.errno === 1062).toBe(false);
    expectSame(r.damaged, await snapshotAll(env));
  }
}

describe.each(servers)('MySQL $version: a concurrent writer cannot get between the re-check and the commit', ({ uri }) => {
  for (const iso of ['READ COMMITTED', 'REPEATABLE READ']) {
    it(`UPDATE of a locked row waits (${iso})`, async () => {
      await withDb(uri, async (env) => {
        const r = await interleave(env, env.dbUri, 'UPDATE $db.a SET v = v + 1000 WHERE id = 1', iso);
        expect(r.blockedWhileApplying).toBe(true);
        expect(r.applyError).toBeNull();
        expect(r.error).toBeNull();
        // The update ran after the commit: 1 (restored) + 1000.
        const [rows] = await env.admin.query<mysql.RowDataPacket[]>(`SELECT v FROM ${env.db}.a WHERE id = 1`);
        expect(Number(rows[0]?.v)).toBe(1001);
        const [rest] = await env.admin.query<mysql.RowDataPacket[]>(`SELECT id, v FROM ${env.db}.a WHERE id > 1 ORDER BY id`);
        expect(rest.map((x) => [x.id, x.v])).toEqual([[2, 2], [3, 3]]);
      });
    });

    it(`DELETE of a locked row waits (${iso})`, async () => {
      await withDb(uri, async (env) => {
        const r = await interleave(env, env.dbUri, 'DELETE FROM $db.a WHERE id = 2', iso);
        expect(r.blockedWhileApplying).toBe(true);
        expect(r.applyError).toBeNull();
        const [rows] = await env.admin.query<mysql.RowDataPacket[]>(`SELECT id, v, u FROM ${env.db}.a ORDER BY id`);
        expect(rows.map((x) => [x.id, x.v, x.u])).toEqual([[1, 1, 'p'], [3, 3, 'r']]);
      });
    });

    it(`INSERT into a key that apply will fill waits, then collides (${iso})`, async () => {
      await withDb(uri, async (env) => {
        const r = await interleave(env, env.dbUri, 'INSERT INTO $db.b VALUES (2, 5)', iso);
        await expectInsertBlocked(env, r);
      });
    });

    it(`INSERT of a unique value that apply will restore waits, then collides (${iso})`, async () => {
      await withDb(uri, async (env) => {
        const r = await interleave(env, env.dbUri, "INSERT INTO $db.a VALUES (50, 0, 'p')", iso);
        await expectInsertBlocked(env, r);
      });
    });
  }

  it('DDL on a plan table waits for the metadata lock until apply ends', async () => {
    await withDb(uri, async (env) => {
      const r = await interleave(env, env.dbUri, 'ALTER TABLE $db.b ADD COLUMN z INT', 'REPEATABLE READ');
      expect(r.blockedWhileApplying).toBe(true);
      expect(r.error).toBeNull();
      const [rows] = await env.admin.query<mysql.RowDataPacket[]>(`SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 'b' AND COLUMN_NAME = 'z'`, [env.db]);
      expect(Number(rows[0]?.n)).toBe(1);
    });
  });

  it('control: without apply holding locks, the same statements are not blocked', async () => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        await scenario(env, undo);
        const t0 = Date.now();
        await env.admin.query(`UPDATE ${env.db}.a SET v = 1 WHERE id = 1`);
        expect(await waiting(env.admin)).toBe(false);
        expect(Date.now() - t0).toBeLessThan(2000);
      });
    });
  });
});
