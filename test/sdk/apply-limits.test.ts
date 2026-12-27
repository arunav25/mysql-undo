import { describe, expect, it } from 'vitest';
import { ApplyRefusedError, createUndo, MemoryLimitError, parsePlan, serializePlan } from '../../src/index.js';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';
import { expectSame, snapshotAll } from '../helpers/plan.js';
import { scenario, withHooks } from '../helpers/apply.js';

describe.each(servers)('MySQL $version: apply limits', ({ uri }) => {
  it('refuses more than 5000 operations', async () => {
    await withDb(uri, async (env) => {
      const hooks = { mutatePlan: (p: import('../../src/index.js').Plan) => ({ ...p, operations: Array.from({ length: 5001 }, (_, i) => ({ ...(p.operations[0] as never as object), seq: i })) as never }) };
      await withHooks(env, hooks, async (undo) => {
        const s = await scenario(env, undo);
        const snap = await snapshotAll(env);
        const err = await s.plan.apply().then(() => undefined, (e: unknown) => e);
        expect(err).toBeInstanceOf(ApplyRefusedError);
        expect((err as ApplyRefusedError).reasons.map((r) => r.code)).toContain('too-many-operations');
        expectSame(snap, await snapshotAll(env));
      });
    });
  });

  it('a plan above maxMemoryBytes is refused before any connection is used', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.big (id INT PRIMARY KEY, bl LONGBLOB) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.big VALUES (1, REPEAT('a', 400000)), (2, REPEAT('b', 400000)), (3, REPEAT('c', 400000))`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.big SET bl = 'x'`);
      const undo = env.undo();
      const plan = await undo.plan(await undo.find({ table: 'big', since }));
      const small = createUndo({ uri: env.dbUri, maxMemoryBytes: 1_048_576 });
      try {
        const snap = await snapshotAll(env);
        await expect(small.apply(parsePlan(serializePlan(plan)))).rejects.toBeInstanceOf(MemoryLimitError);
        expectSame(snap, await snapshotAll(env));
      } finally {
        await small.close();
      }
    });
  });
});
