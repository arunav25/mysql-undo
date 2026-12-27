import type mysql from 'mysql2/promise';
import { afterEach, describe, expect, it } from 'vitest';
import { ApplyFailedError, ApplyOutcomeUnknownError } from '../../src/index.js';
import { servers } from '../helpers/servers.js';
import { sleep, withDb, type Env } from '../helpers/sdk.js';
import { expectSame, snapshotAll } from '../helpers/plan.js';
import { diffSnapshots, type TableSnapshot } from '../helpers/snapshot.js';
import { scenario, withHooks } from '../helpers/apply.js';
import { startProxy, type Proxy } from '../helpers/proxy.js';
import type { ApplyHooks } from '../../src/apply/types.js';

const same = (a: Map<string, TableSnapshot>, b: Map<string, TableSnapshot>) => [...a].every(([k, v]) => diffSnapshots(v, b.get(k) as TableSnapshot).length === 0);

/** Waits until the server holds no lock in the test database: the apply session ended and its transaction was rolled back. */
async function waitNoLocks(env: Env): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const [rows] = await env.admin.query<mysql.RowDataPacket[]>('SELECT COUNT(*) AS n FROM performance_schema.data_locks WHERE OBJECT_SCHEMA = ?', [env.db]);
    if (Number(rows[0]?.n) === 0) return;
    await sleep(100);
  }
  throw new Error('the apply transaction is still open on the server');
}

describe.each(servers)('MySQL $version: a network that goes silent', ({ uri }) => {
  let proxy: Proxy | undefined;
  afterEach(async () => {
    await proxy?.close();
    proxy = undefined;
  });

  it('during the writes: apply fails inside its deadline, the server rolls back, the tables are unchanged', async () => {
    await withDb(uri, async (env) => {
      const p = (proxy = await startProxy(uri));
      const hooks: ApplyHooks = { beforeStatement: (i) => { if (i === 1) p.freeze(); } };
      await withHooks(env, hooks, async (undo) => {
        const s = await scenario(env, undo);
        const damaged = await snapshotAll(env);
        const t0 = Date.now();
        const err = await s.plan.apply({ timeoutMs: 2000 }).then(() => undefined, (e: unknown) => e);
        const took = Date.now() - t0;
        expect(err).toBeInstanceOf(ApplyFailedError);
        expect((err as ApplyFailedError).rollback).toBe('by-server');
        expect((err as ApplyFailedError).writesStarted).toBe(true);
        expect(took).toBeLessThan(6000);
        await waitNoLocks(env);
        expectSame(damaged, await snapshotAll(env));
      }, {}, { uri: p.uri(env.dbUri) });
    });
  });

  it('after COMMIT was sent and the reply is lost: the outcome is unknown, and apply settles', async () => {
    await withDb(uri, async (env) => {
      const p = (proxy = await startProxy(uri));
      const hooks: ApplyHooks = {
        commitWaitMs: 1500,
        commit: async (send) => {
          p.dropReplies();
          await send();
        },
      };
      await withHooks(env, hooks, async (undo) => {
        const s = await scenario(env, undo);
        const t0 = Date.now();
        const err = await s.plan.apply({ timeoutMs: 20_000 }).then(() => undefined, (e: unknown) => e);
        expect(Date.now() - t0).toBeLessThan(8000);
        expect(err).toBeInstanceOf(ApplyOutcomeUnknownError);
        expect(err).not.toBeInstanceOf(ApplyFailedError);
        expect((err as Error).message).toMatch(/^The outcome is unknown:/);
        // The COMMIT reached the server here, so the undo is in. The error class does not claim that: only a fresh look can.
        await sleep(300);
        expectSame(s.before, await snapshotAll(env));
      }, {}, { uri: p.uri(env.dbUri) });
    });
  });

  it('after COMMIT was sent and the network is frozen in both directions: the outcome is unknown, and apply settles', async () => {
    await withDb(uri, async (env) => {
      const p = (proxy = await startProxy(uri));
      const hooks: ApplyHooks = {
        commitWaitMs: 1500,
        commit: async (send) => {
          const sent = send();
          p.freeze();
          await sent;
        },
      };
      await withHooks(env, hooks, async (undo) => {
        const s = await scenario(env, undo);
        const damaged = await snapshotAll(env);
        const t0 = Date.now();
        const err = await s.plan.apply({ timeoutMs: 20_000 }).then(() => undefined, (e: unknown) => e);
        expect(Date.now() - t0).toBeLessThan(8000);
        expect(err).toBeInstanceOf(ApplyOutcomeUnknownError);
        await waitNoLocks(env);
        // Whether the COMMIT got through before the freeze is not known to the caller. The table is the old state or the new one, never a mix.
        const now = await snapshotAll(env);
        expect(same(now, s.before) || same(now, damaged)).toBe(true);
      }, {}, { uri: p.uri(env.dbUri) });
    });
  });
});
