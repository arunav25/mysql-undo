import { describe, expect, it } from 'vitest';
import { ApplyRefusedError, parsePlan, serializePlan } from '../../src/index.js';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';
import { expectSame, snapshotAll } from '../helpers/plan.js';
import { scenario, withHooks } from '../helpers/apply.js';

const refusal = async (p: Promise<unknown>): Promise<ApplyRefusedError> => {
  const err = await p.then(() => undefined, (e: unknown) => e);
  expect(err).toBeInstanceOf(ApplyRefusedError);
  return err as ApplyRefusedError;
};

describe.each(servers)('MySQL $version: apply re-checks the data', ({ uri }) => {
  it.each([
    ['an updated row', 'UPDATE $db.a SET v = 555 WHERE id = 1', 'value-changed'],
    ['a deleted row', 'DELETE FROM $db.b WHERE id = 9', 'row-missing'],
    ['a colliding insert', 'INSERT INTO $db.b VALUES (2, 1)', 'key-taken'],
    ['a taken unique value', "UPDATE $db.a SET u = 'p' WHERE id = 3", 'value-changed'],
  ])('refuses after %s changed between plan and apply', async (_n, sql, kind) => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo);
        await env.admin.query(sql.replaceAll('$db', env.db));
        const changed = await snapshotAll(env);
        const err = await refusal(s.plan.apply());
        expect(err.conflicts.map((c) => c.kind)).toContain(kind);
        expectSame(changed, await snapshotAll(env));
      });
    });
  });

  it('refuses after DDL on a plan table, with no writes', async () => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo);
        await env.admin.query(`ALTER TABLE ${env.db}.b ADD COLUMN z INT`);
        const changed = await snapshotAll(env);
        const err = await refusal(s.plan.apply());
        expect(err.reasons.map((r) => r.code)).toContain('schema-changed');
        expectSame(changed, await snapshotAll(env));
      });
    });
  });

  it('refuses DDL that was undone again (same definition, but the table was recreated)', async () => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo);
        await env.admin.query(`ALTER TABLE ${env.db}.b ADD COLUMN z INT`);
        await env.admin.query(`ALTER TABLE ${env.db}.b DROP COLUMN z`);
        const err = await refusal(s.plan.apply());
        expect(err.reasons.map((r) => r.code).some((c) => c === 'schema-changed' || c === 'schema-unproven')).toBe(true);
      });
    });
  });

  it('refuses a second apply of the same object', async () => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo);
        await s.plan.apply();
        const restored = await snapshotAll(env);
        expectSame(s.before, restored);
        const err = await refusal(s.plan.apply());
        expect(err.reasons[0]?.code).toBe('already-applied');
        expectSame(restored, await snapshotAll(env));
      });
    });
  });

  it('refuses a second apply of the plan file, for insert, update and delete operations', async () => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo);
        const text = serializePlan(s.plan);
        expect(new Set(s.plan.operations.map((o) => o.kind))).toEqual(new Set(['insert', 'update', 'delete']));
        await undo.apply(parsePlan(text));
        const restored = await snapshotAll(env);
        const second = env.undo();
        const err = await refusal(second.apply(parsePlan(text)));
        const kinds = new Set(err.conflicts.map((c) => c.kind));
        expect(kinds).toEqual(new Set(['value-changed', 'row-missing', 'key-taken']));
        expectSame(restored, await snapshotAll(env));
      });
    });
  });

  it('refuses a plan with nothing to apply', async () => {
    await withDb(uri, async (env) => {
      const undo = env.undo();
      await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
      await env.admin.query(`INSERT INTO ${env.db}.t VALUES (1, 1)`);
      const since = await env.cleanWindow();
      await env.admin.query(`UPDATE ${env.db}.t SET v = 2`);
      await env.admin.query(`UPDATE ${env.db}.t SET v = 1`);
      const plan = await undo.plan(await undo.find({ table: 't', since }));
      expect(plan.operations).toEqual([]);
      const err = await refusal(plan.apply());
      expect(err.reasons.map((r) => r.code)).toContain('empty-plan');
    });
  });

  it('refuses a call while the same plan is being applied', async () => {
    await withDb(uri, async (env) => {
      let release = (): void => undefined;
      const gate = new Promise<void>((r) => (release = r));
      let entered = (): void => undefined;
      const inside = new Promise<void>((r) => (entered = r));
      await withHooks(env, { afterLock: async () => { entered(); await gate; } }, async (undo) => {
        const s = await scenario(env, undo);
        const first = s.plan.apply();
        await inside;
        const err = await refusal(s.plan.apply());
        expect(err.reasons[0]?.code).toBe('already-running');
        release();
        await first;
        expectSame(s.before, await snapshotAll(env));
      });
    });
  });
});
