import { describe, expect, it } from 'vitest';
import { parsePlan, PrivilegeError, serializePlan, createUndo } from '../../src/index.js';
import { servers } from '../helpers/servers.js';
import { makeUser, withDb } from '../helpers/sdk.js';
import { expectSame, snapshotAll } from '../helpers/plan.js';
import { scenario, withHooks } from '../helpers/apply.js';

describe.each(servers)('MySQL $version: write privileges', ({ uri }) => {
  it.each([
    ['none', ['SELECT'], ['SELECT', 'UPDATE', 'INSERT', 'DELETE']],
    ['INSERT and DELETE, no UPDATE', ['SELECT', 'INSERT', 'DELETE'], ['UPDATE']],
    ['SELECT and UPDATE, no INSERT or DELETE', ['SELECT', 'UPDATE'], ['INSERT', 'DELETE']],
  ])('a user with %s gets a PrivilegeError and nothing changes', async (_n, grants, missing) => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo);
        const text = serializePlan(s.plan);
        const snap = await snapshotAll(env);
        const user = await makeUser(env, ['REPLICATION SLAVE, REPLICATION CLIENT ON *.*', ...grants.map((g) => `${g} ON ${env.db}.*`)]);
        const limited = createUndo({ uri: user.uri, allowPublicKeyRetrieval: true });
        try {
          const err = await limited.apply(parsePlan(text)).then(() => undefined, (e: unknown) => e);
          expect(err).toBeInstanceOf(PrivilegeError);
          expect(missing).toContain((err as PrivilegeError).grant);
          expect((err as PrivilegeError).hint).toMatch(/GRANT/);
        } finally {
          await limited.close();
          await user.drop();
        }
        expectSame(snap, await snapshotAll(env));
      });
    });
  });
});
