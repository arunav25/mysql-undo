import { afterEach, describe, expect, it } from 'vitest';
import { ApplyRefusedError } from '../../src/index.js';
import { withHooks } from '../helpers/apply.js';
import { startProxy, type Proxy } from '../helpers/proxy.js';
import { connect, withDb, type Admin } from '../helpers/sdk.js';
import { fullMetadataServer, servers } from '../helpers/servers.js';
import { diffSnapshots, snapshotTable } from '../helpers/snapshot.js';

// Two real 8.4 servers. They have the same version and the same server_id, so only server_uuid tells them apart.
const first = servers[1].uri;
const second = fullMetadataServer.uri;

const setUp = async (c: Admin, db: string) => {
  await c.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT NOT NULL)`);
  await c.query(`INSERT INTO ${db}.t VALUES (1, 10), (2, 20)`);
};
const damage = (c: Admin, db: string) => c.query(`UPDATE ${db}.t SET v = 0`);

describe('MySQL 8.4: the write connection reaches another server than the checks', () => {
  let proxy: Proxy | undefined;
  afterEach(async () => {
    await proxy?.close();
    proxy = undefined;
  });

  const run = async (switchServer: boolean) =>
    withDb(first, async (env) => {
      const p = (proxy = await startProxy(first));
      const other = await connect(second);
      try {
        // The other server holds the same table with the same damaged rows, so no row or schema check can notice the switch.
        await other.query(`CREATE DATABASE ${env.db}`);
        await setUp(other, env.db);
        await damage(other, env.db);
        await setUp(env.admin, env.db);
        const original = await snapshotTable(env.admin, env.db, 't');
        const since = await env.cleanWindow();
        await damage(env.admin, env.db);
        const damaged = await snapshotTable(env.admin, env.db, 't');
        const otherBefore = await snapshotTable(other, env.db, 't');
        let mark = 0;
        const hooks = {
          afterEarlyCheck: async () => {
            mark = p.sent().length;
            if (switchServer) p.retarget(second);
          },
        };
        return await withHooks(env, hooks, async (undo) => {
          const plan = await undo.plan(await undo.find({ table: 't', since }));
          expect(plan.applicable).toBe(true);
          const outcome = await plan.apply().then((r) => r, (e: unknown) => e);
          return {
            outcome,
            sentByWriter: p.sent().slice(mark),
            firstVsOriginal: diffSnapshots(original, await snapshotTable(env.admin, env.db, 't')),
            firstVsDamaged: diffSnapshots(damaged, await snapshotTable(env.admin, env.db, 't')),
            otherChanged: diffSnapshots(otherBefore, await snapshotTable(other, env.db, 't')),
          };
        }, {}, { uri: p.uri(env.dbUri) });
      } finally {
        await other.query(`DROP DATABASE IF EXISTS ${env.db}`);
        await other.end();
      }
    });

  it('refuses with server-mismatch before it locks or writes a row, and both servers are unchanged', async () => {
    const r = await run(true);
    expect(r.otherChanged).toEqual([]);
    expect(r.firstVsDamaged).toEqual([]);
    expect(r.outcome).toBeInstanceOf(ApplyRefusedError);
    expect((r.outcome as ApplyRefusedError).reasons.map((x) => x.code)).toEqual(['server-mismatch']);
    expect((r.outcome as ApplyRefusedError).reasons[0]?.message).toContain('write connection');
    expect(r.sentByWriter).toContain('@@server_uuid');
    expect(r.sentByWriter).not.toMatch(/FOR UPDATE|UPDATE `|COMMIT/);
  }, 60_000);

  it('applies through the same proxy when every connection reaches the same server', async () => {
    const r = await run(false);
    expect(r.outcome).toMatchObject({ status: 'committed', rows: { update: 2 } });
    expect(r.firstVsOriginal).toEqual([]);
    expect(r.otherChanged).toEqual([]);
  }, 60_000);
});
