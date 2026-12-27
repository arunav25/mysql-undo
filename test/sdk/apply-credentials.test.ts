import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { createUndo, parsePlan, serializePlan } from '../../src/index.js';
import { createUndoWithHooks } from '../../src/undo.js';
import { servers } from '../helpers/servers.js';
import { makeUser, withDb, withUser } from '../helpers/sdk.js';
import { scenario } from '../helpers/apply.js';

const PASSWORD = 'Th0w@way:p/ss%#1';

function leaks(value: unknown, password: string, uri: string): string[] {
  const e = value as Error & { cause?: unknown };
  const text = [String(value), e?.message, e?.stack ?? '', JSON.stringify(value), inspect(value, { depth: 8 }), inspect(e?.cause, { depth: 8 }), String((e?.cause as Error | undefined)?.stack)].join('\n');
  return [password, encodeURIComponent(password), encodeURI(password), Buffer.from(password).toString('base64'), uri].filter((s) => text.includes(s));
}

describe.each(servers)('MySQL $version: apply never shows the password or the URI', ({ uri }) => {
  it('in a refusal, a failure, an unknown outcome and a driver error, and not in the result', async () => {
    await withDb(uri, async (env) => {
      const user = await makeUser(env, ['ALL ON *.*'], PASSWORD);
      try {
        const run = async (hooks: Parameters<typeof createUndoWithHooks>[1]['apply'], mutate?: () => Promise<void>) => {
          const undo = createUndoWithHooks({ uri: user.uri, allowPublicKeyRetrieval: true }, { apply: hooks ?? {} });
          try {
            const s = await scenario(env, undo);
            await mutate?.();
            return await s.plan.apply().then((r) => ({ ok: r }), (e: unknown) => ({ err: e }));
          } finally {
            await undo.close();
          }
        };
        const mk = async () => {
          await env.admin.query(`DROP DATABASE ${env.db}`);
          await env.admin.query(`CREATE DATABASE ${env.db}`);
        };
        // Refusal.
        let r = await run({}, () => env.admin.query(`UPDATE ${env.db}.a SET v = 555 WHERE id = 1`).then(() => undefined));
        expect(r).toHaveProperty('err');
        expect(leaks((r as { err: unknown }).err, PASSWORD, user.uri)).toEqual([]);
        await mk();
        // Failure from a hook that puts the secrets in its message.
        r = await run({ beforeStatement: () => { throw new Error(`boom ${user.uri} ${PASSWORD} ${encodeURIComponent(PASSWORD)}`); } });
        expect((r as { err: Error }).err.name).toBe('ApplyFailedError');
        expect(leaks((r as { err: unknown }).err, PASSWORD, user.uri)).toEqual([]);
        await mk();
        // Unknown outcome, with secrets in the cause.
        r = await run({ commit: async () => { throw new Error(`lost ${user.uri} ${PASSWORD}`); } });
        expect((r as { err: Error }).err.name).toBe('ApplyOutcomeUnknownError');
        expect(leaks((r as { err: unknown }).err, PASSWORD, user.uri)).toEqual([]);
        await mk();
        // Success result.
        r = await run({});
        expect(JSON.stringify((r as { ok: unknown }).ok)).not.toContain(PASSWORD);
        expect(JSON.stringify((r as { ok: unknown }).ok)).not.toContain('mysql://');
      } finally {
        await user.drop();
      }
    });
  }, 60_000);

  it('a wrong password at apply time', async () => {
    await withDb(uri, async (env) => {
      const undo = env.undo();
      const s = await scenario(env, undo);
      const bad = withUser(env.dbUri, 'root', PASSWORD);
      const other = createUndo({ uri: bad });
      try {
        const err = await other.apply(parsePlan(serializePlan(s.plan))).then(() => undefined, (e: unknown) => e);
        expect(err).toBeInstanceOf(Error);
        expect(leaks(err, PASSWORD, bad)).toEqual([]);
      } finally {
        await other.close();
      }
    });
  });
});
