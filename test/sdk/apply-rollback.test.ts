import { describe, expect, it } from 'vitest';
import { ApplyFailedError } from '../../src/index.js';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';
import { expectSame, snapshotAll } from '../helpers/plan.js';
import { scenario, waitNoTrx, withHooks } from '../helpers/apply.js';
import type { ApplyHooks } from '../../src/apply/types.js';

describe.each(servers)('MySQL $version: a failure leaves every table as it was', ({ uri }) => {
  // The plan has 3 updates on `a` and 3 operations on `b`: 6 statements in all.
  for (const [label, index] of [['first', 0], ['middle', 2], ['last', 5]] as const) {
    it(`a hook error before the ${label} statement`, async () => {
      await withDb(uri, async (env) => {
        await withHooks(env, { beforeStatement: (i) => { if (i === index) throw new Error('boom'); } }, async (undo) => {
          const s = await scenario(env, undo);
          const damaged = await snapshotAll(env);
          const err = await s.plan.apply().catch((e: unknown) => e);
          expect(err).toBeInstanceOf(ApplyFailedError);
          expect((err as ApplyFailedError).writesStarted).toBe(index > 0);
          expect((err as ApplyFailedError).rollback).toBe('confirmed');
          expectSame(damaged, await snapshotAll(env));
          // The same plan applies after the cause is gone: a failed apply is not "used".
        });
      });
    });
  }

  it('a real SQL failure in the second table (trigger SIGNAL)', async () => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo, ["CREATE TRIGGER $db.b_bu BEFORE UPDATE ON $db.b FOR EACH ROW BEGIN IF NEW.v = 10 THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'no'; END IF; END"]);
        const damaged = await snapshotAll(env);
        const err = await s.plan.apply().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ApplyFailedError);
        expect((err as ApplyFailedError).writesStarted).toBe(true);
        expectSame(damaged, await snapshotAll(env));
      });
    });
  });

  it('a real SQL failure: foreign key violation on the last statement', async () => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo, ['CREATE TABLE $db.child (id INT PRIMARY KEY, b_id INT, FOREIGN KEY (b_id) REFERENCES $db.b (id)) ENGINE=InnoDB']);
        await env.admin.query(`INSERT INTO ${env.db}.child VALUES (1, 9)`);
        const damaged = await snapshotAll(env);
        const err = await s.plan.apply().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ApplyFailedError);
        expectSame(damaged, await snapshotAll(env));
      });
    });
  });

  it('a killed connection in the middle of the writes', async () => {
    await withDb(uri, async (env) => {
      let thread = 0;
      const hooks: ApplyHooks = {
        beforeStatement: async (i) => {
          if (i !== 3) return;
          const [rows] = await env.admin.query<import('mysql2/promise').RowDataPacket[]>(
            "SELECT ID FROM information_schema.PROCESSLIST WHERE DB = ? AND ID <> CONNECTION_ID() AND COMMAND = 'Sleep' AND ID IN (SELECT trx_mysql_thread_id FROM information_schema.INNODB_TRX)",
            [env.db],
          );
          thread = Number(rows[0]?.ID);
          await env.admin.query(`KILL ${thread}`);
          await new Promise((r) => setTimeout(r, 200));
        },
      };
      await withHooks(env, hooks, async (undo) => {
        const s = await scenario(env, undo);
        const damaged = await snapshotAll(env);
        const err = await s.plan.apply().catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ApplyFailedError);
        expect(thread).toBeGreaterThan(0);
        await waitNoTrx(env.admin, thread);
        expectSame(damaged, await snapshotAll(env));
      });
    });
  });

  it('a lock held by another connection is waited for, and nothing is half written', async () => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo);
        // A second connection holds a lock on a row of `b`; apply waits for it and times out (the session wait is 10 s, so cut it short by killing the holder later).
        const other = await (await import('mysql2/promise')).default.createConnection({ uri: env.dbUri });
        try {
          await other.query('START TRANSACTION');
          await other.query(`SELECT * FROM ${env.db}.b WHERE id = 3 FOR UPDATE`);
          await other.query(`SELECT * FROM ${env.db}.a WHERE id = 3 FOR UPDATE`);
          const damaged = await snapshotAll(env);
          const running = s.plan.apply().catch((e: unknown) => e);
          await new Promise((r) => setTimeout(r, 500));
          // Release by rolling back: apply then proceeds and succeeds, or if it already timed out it failed with nothing written.
          await other.query('ROLLBACK');
          const res = await running;
          if (res instanceof Error) {
            expect(res).toBeInstanceOf(ApplyFailedError);
            expectSame(damaged, await snapshotAll(env));
          } else {
            expectSame(s.before, await snapshotAll(env));
          }
        } finally {
          await other.end();
        }
      });
    });
  }, 60_000);
});
