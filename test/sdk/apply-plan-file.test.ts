/* eslint-disable @typescript-eslint/no-explicit-any */
import { describe, expect, it } from 'vitest';
import { ApplyRefusedError, createUndo, parsePlan, PlanFileError, serializePlan } from '../../src/index.js';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';
import { expectSame, snapshotAll } from '../helpers/plan.js';
import { editPlanFile, scenario, withHooks } from '../helpers/apply.js';

describe.each(servers)('MySQL $version: apply does not trust the plan file', ({ uri }) => {
  const refused = (code: string) => async (text: string, env: Parameters<Parameters<typeof withDb>[1]>[0], run = env.undo()) => {
    const snap = await snapshotAll(env);
    const err = await run.apply(parsePlan(text)).then(() => undefined, (e: unknown) => e);
    expect(err).toBeInstanceOf(ApplyRefusedError);
    expect((err as ApplyRefusedError).reasons.map((r) => r.code)).toContain(code);
    expectSame(snap, await snapshotAll(env));
  };

  it.each([
    ['another server_uuid', 'server-mismatch', (p: Record<string, any>) => { p.source.serverUuid = '00000000-0000-0000-0000-000000000000'; }],
    ['another server_id', 'server-mismatch', (p: Record<string, any>) => { p.source.serverId += 1; }],
    ['another version', 'server-mismatch', (p: Record<string, any>) => { p.source.serverVersion = '5.7.44'; }],
    ['a schema fingerprint that differs', 'schema-changed', (p: Record<string, any>) => { p.source.tables[0].fingerprint = 'ab'; }],
    ['an operation on a table the plan does not list', 'invalid-plan', (p: Record<string, any>) => { p.operations[0].table = 'other'; }],
    ['other key columns', 'invalid-plan', (p: Record<string, any>) => { p.operations[0].keyColumns = ['v']; }],
    ['an image column dropped', 'invalid-plan', (p: Record<string, any>) => { delete p.operations.find((o: any) => o.target).target.v; }],
    ['an extra image column', 'column-mismatch', (p: Record<string, any>) => { for (const o of p.operations) { if (o.target) o.target.zz = 1; if (o.expect) o.expect.zz = 1; } }],
    ['a plan that says it is not applicable', 'not-applicable', (p: Record<string, any>) => { p.applicable = false; }],
  ])('refuses %s', async (_n, code, mutate) => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo);
        await refused(code)(editPlanFile(serializePlan(s.plan), mutate), env);
      });
    });
  });

  it('refuses an altered file, an old format and an unknown format', async () => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo);
        const text = serializePlan(s.plan);
        const snap = await snapshotAll(env);
        const altered = text.replace('"v":1', '"v":7');
        expect(altered).not.toBe(text);
        expect(() => parsePlan(altered)).toThrow(expect.objectContaining({ kind: 'checksum' }));
        for (const v of [1, 2, 'x']) {
          const other = JSON.stringify({ ...JSON.parse(text), formatVersion: v });
          expect(() => parsePlan(other)).toThrow(expect.objectContaining({ kind: 'version' }));
        }
        // A plan object that claims another version is refused by apply too.
        await expect(undo.apply({ ...s.plan, formatVersion: 1 } as never)).rejects.toBeInstanceOf(PlanFileError);
        expectSame(snap, await snapshotAll(env));
      });
    });
  });

  it('a plan object changed after plan() is checked like a file', async () => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo);
        const snap = await snapshotAll(env);
        const tampered = { ...s.plan, operations: s.plan.operations.map((o) => ({ ...o, table: 'nope' })) };
        const err = await undo.apply(tampered as never).then(() => undefined, (e: unknown) => e);
        expect(err).toBeInstanceOf(ApplyRefusedError);
        expectSame(snap, await snapshotAll(env));
      });
    });
  });

  it('a hand-made file with a fixed checksum can write what the database checks allow (checksum is not authentication)', async () => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo);
        const text = editPlanFile(serializePlan(s.plan), (p) => {
          const op = p.operations.find((o: any) => o.kind === 'update' && o.table === 'a' && o.key.id === 1);
          op.target.v = 4242;
        });
        await env.undo().apply(parsePlan(text));
        const [rows] = await env.admin.query<import('mysql2/promise').RowDataPacket[]>(`SELECT v FROM ${env.db}.a WHERE id = 1`);
        expect(Number(rows[0]?.v)).toBe(4242);
      });
    });
  });
});

describe('a plan from one server is refused by another', () => {
  it('8.0 plan against 8.4', async () => {
    const [a, b] = servers;
    await withDb(a.uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo);
        const text = serializePlan(s.plan);
        const snap = await snapshotAll(env);
        const other = createUndo({ uri: b.uri });
        try {
          const err = await other.apply(parsePlan(text)).then(() => undefined, (e: unknown) => e);
          expect(err).toBeInstanceOf(ApplyRefusedError);
          expect((err as ApplyRefusedError).reasons[0]?.code).toBe('server-mismatch');
        } finally {
          await other.close();
        }
        expectSame(snap, await snapshotAll(env));
      });
    });
  });
});
