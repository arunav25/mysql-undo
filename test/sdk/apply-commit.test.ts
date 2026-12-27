import { describe, expect, it } from 'vitest';
import { ApplyFailedError, ApplyOutcomeUnknownError, ApplyRefusedError } from '../../src/index.js';
import { servers } from '../helpers/servers.js';
import { sleep, withDb } from '../helpers/sdk.js';
import { diffSnapshots } from '../helpers/snapshot.js';
import { expectSame, snapshotAll } from '../helpers/plan.js';
import { scenario, waitNoTrx, withHooks } from '../helpers/apply.js';
import type { ApplyHooks } from '../../src/apply/types.js';

const same = (a: Map<string, import('../helpers/snapshot.js').TableSnapshot>, b: Map<string, import('../helpers/snapshot.js').TableSnapshot>) =>
  [...a].every(([k, v]) => diffSnapshots(v, b.get(k) as never).length === 0);

describe.each(servers)('MySQL $version: COMMIT and its unknown outcome', ({ uri }) => {
  it('a connection destroyed before COMMIT is sent is unknown, and the tables are unchanged', async () => {
    await withDb(uri, async (env) => {
      let thread = 0;
      const hooks: ApplyHooks = {
        beforeCommit: (c) => { thread = c.threadId; },
        commit: async (send, conn) => { conn.destroy(); await send(); },
      };
      await withHooks(env, hooks, async (undo) => {
        const s = await scenario(env, undo);
        const damaged = await snapshotAll(env);
        const err = await s.plan.apply().then(() => undefined, (e: unknown) => e);
        expect(err).toBeInstanceOf(ApplyOutcomeUnknownError);
        expect(err).not.toBeInstanceOf(ApplyFailedError);
        expect(err).not.toBeInstanceOf(ApplyRefusedError);
        expect((err as Error).message).toMatch(/^The outcome is unknown:/);
        expect((err as Error).message).not.toMatch(/rolled back|succeeded/i);
        expect((err as ApplyOutcomeUnknownError).hint).toMatch(/find\(\) and plan\(\)/);
        await waitNoTrx(env.admin, thread);
        // Here it was not committed. The error class does not say so: only a fresh look at the tables can.
        expectSame(damaged, await snapshotAll(env));
        // A second apply of the same object refuses until someone has looked.
        const again = await s.plan.apply().then(() => undefined, (e: unknown) => e);
        expect((again as ApplyRefusedError).reasons[0]?.code).toBe('outcome-unknown-earlier');
      });
    });
  });

  it('a connection that dies after COMMIT was sent is unknown; the tables hold the old or the new state, never a mix', async () => {
    await withDb(uri, async (env) => {
      let thread = 0;
      const hooks: ApplyHooks = {
        beforeCommit: (c) => { thread = c.threadId; },
        commit: async (send, conn) => {
          void send().catch(() => undefined);
          conn.destroy();
          throw new Error('connection lost');
        },
      };
      await withHooks(env, hooks, async (undo) => {
        const s = await scenario(env, undo);
        const damaged = await snapshotAll(env);
        const err = await s.plan.apply().then(() => undefined, (e: unknown) => e);
        expect(err).toBeInstanceOf(ApplyOutcomeUnknownError);
        await waitNoTrx(env.admin, thread);
        await sleep(300);
        const now = await snapshotAll(env);
        expect(same(now, damaged) || same(now, s.before)).toBe(true);
      });
    });
  });

  it('a COMMIT that runs and returns, then a lost reply, is unknown even though the data is committed', async () => {
    await withDb(uri, async (env) => {
      const hooks: ApplyHooks = { commit: async (send) => { await send(); throw new Error('reply lost'); } };
      await withHooks(env, hooks, async (undo) => {
        const s = await scenario(env, undo);
        const err = await s.plan.apply().then(() => undefined, (e: unknown) => e);
        expect(err).toBeInstanceOf(ApplyOutcomeUnknownError);
        expectSame(s.before, await snapshotAll(env));
      });
    });
  });

  it('a connection lost before COMMIT is a failure, not unknown', async () => {
    await withDb(uri, async (env) => {
      let thread = 0;
      await withHooks(env, { beforeCommit: (c) => { thread = c.threadId; c.destroy(); } }, async (undo) => {
        const s = await scenario(env, undo);
        const damaged = await snapshotAll(env);
        const err = await s.plan.apply().then(() => undefined, (e: unknown) => e);
        expect(err).toBeInstanceOf(ApplyFailedError);
        expect((err as ApplyFailedError).rollback).toBe('by-server');
        await waitNoTrx(env.admin, thread);
        expectSame(damaged, await snapshotAll(env));
      });
    });
  });

  it('close() after the COMMIT mark gives unknown', async () => {
    await withDb(uri, async (env) => {
      let u: { close(): Promise<void> } | undefined;
      const hooks: ApplyHooks = { commit: async (send) => { void u?.close(); await sleep(100); await send(); } };
      await withHooks(env, hooks, async (undo) => {
        u = undo;
        const s = await scenario(env, undo);
        const err = await s.plan.apply().then(() => undefined, (e: unknown) => e);
        expect(err).toBeInstanceOf(ApplyOutcomeUnknownError);
      });
    });
  });

  it('close() before the mark gives ClosedError, and nothing is written', async () => {
    await withDb(uri, async (env) => {
      let u: { close(): Promise<void> } | undefined;
      await withHooks(env, { beforeStatement: async (i) => { if (i === 2) { void u?.close(); await sleep(100); } } }, async (undo) => {
        u = undo;
        const s = await scenario(env, undo);
        const damaged = await snapshotAll(env);
        const err = await s.plan.apply().then(() => undefined, (e: unknown) => e);
        expect((err as Error).name).toBe('ClosedError');
        await sleep(500);
        expectSame(damaged, await snapshotAll(env));
      });
    });
  });

  it('the deadline before the mark is a failure with a rollback', async () => {
    await withDb(uri, async (env) => {
      await withHooks(env, { afterLock: async () => { await sleep(1500); } }, async (undo) => {
        const s = await scenario(env, undo);
        const damaged = await snapshotAll(env);
        const err = await s.plan.apply({ timeoutMs: 500 }).then(() => undefined, (e: unknown) => e);
        expect(err).toBeInstanceOf(ApplyFailedError);
        expect((err as Error).message).toMatch(/deadline/);
        await sleep(500);
        expectSame(damaged, await snapshotAll(env));
      });
    });
  });
});
