import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { EXIT_BY_CODE } from '../../src/cli/exit.js';
import { cliEnv, list, numberOf, wideTable, fresh, last } from '../helpers/cli-scenario.js';
import { jsonOf, runCli, tempDir } from '../helpers/cli.js';
import { makeUser, withDb } from '../helpers/sdk.js';
import { servers } from '../helpers/servers.js';
import { startProxy } from '../helpers/proxy.js';

const UNREACHABLE = 'mysql://u:not-a-real-pw-77@127.0.0.1:1/db';

describe('exit codes that need no database', () => {
  it('3: a usage error is found before any connection, quickly', async () => {
    for (const args of [['--last', 'soon'], ['--last', '10m', '--nope'], ['--last', '10m', '--password-prompt'], ['apply'], ['--last', '10m', '--table', 'a.b.c'], ['--last', '10m', '--choose', 'x'], ['doctor', 'extra'], []]) {
      const r = await runCli(args, { env: { DATABASE_URL: UNREACHABLE } });
      expect(r.code, args.join(' ')).toBe(3);
      expect(r.ms, args.join(' ')).toBeLessThan(5000);
      expect(r.out).toBe('');
    }
  });

  it('3: no connection given', async () => {
    const r = await runCli(['doctor']);
    expect(r.code).toBe(3);
    expect(r.err).toContain('No connection given');
  });

  it('4: a server that is not there', async () => {
    for (const cmd of [['--last', '10m'], ['doctor']]) {
      const r = await runCli(cmd, { env: { DATABASE_URL: UNREACHABLE } });
      expect(r.code, cmd.join(' ')).toBe(4);
    }
  });

  it('every error code of the SDK has an exit code, and none is stale', () => {
    const src = readFileSync('src/errors.ts', 'utf8');
    const union = [...(/export type UndoErrorCode =([^;]*);/s.exec(src)?.[1] ?? '').matchAll(/'([A-Z_]+)'/g)].map((m) => m[1]).sort();
    const supers = [...new Set([...src.matchAll(/super\(\s*'([A-Z_]+)'/g)].map((m) => m[1]))].sort();
    expect(Object.keys(EXIT_BY_CODE).sort()).toEqual(union);
    expect(supers.every((c) => c !== undefined && c in EXIT_BY_CODE)).toBe(true);
    expect(Object.values(EXIT_BY_CODE).every((c) => c >= 0 && c <= 5)).toBe(true);
  });
});

describe.each(servers)('MySQL $version: exit codes', ({ uri }) => {
  it('0 listing, 1 nothing, 2 conflict and refusal, 4 login and privileges, 3 bad schema-less table', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const { admin, db } = env;
        await wideTable(env);
        await fresh(env);
        await admin.query(`UPDATE ${db}.t SET n = 5`);
        const doc = jsonOf(await list(env, ['--last', await last(env), '--table', 't', '--json'], tmp.dir));
        expect(doc.exitCode).toBe(0);
        const n = String(numberOf(doc, 'update'));
        const made = await list(env, ['--last', await last(env), '--table', 't', '--choose', n], tmp.dir);
        expect(made.code, made.err).toBe(0);

        // 2: the data changed after the plan. --yes does not skip the check.
        await admin.query(`UPDATE ${db}.t SET n = 99 WHERE id = 2`);
        const snapshot = JSON.stringify((await admin.query(`SELECT * FROM ${db}.t ORDER BY id`))[0]);
        const refused = await runCli(['apply', 'undo.plan.json', '--yes', '--json'], { cwd: tmp.dir, env: cliEnv(env) });
        expect(refused.code, refused.err).toBe(2);
        expect(jsonOf(refused)).toMatchObject({ ok: false, command: 'apply', exitCode: 2, error: { code: 'APPLY_REFUSED' } });
        expect(JSON.stringify((await admin.query(`SELECT * FROM ${db}.t ORDER BY id`))[0])).toBe(snapshot);

        // 3: a plan file that is not there.
        const bad = await runCli(['apply', 'missing.json', '--yes'], { cwd: tmp.dir, env: cliEnv(env) });
        expect(bad.code).toBe(3);

        // 1: a table with no changes.
        await admin.query(`CREATE TABLE ${db}.quiet (id INT PRIMARY KEY) ENGINE=InnoDB`);
        expect((await list(env, ['--last', await last(env), '--table', 'quiet'], tmp.dir)).code).toBe(1);

        // 4: wrong password, and a user without the replication privileges.
        const wrong = await runCli(['--last', await last(env), '--table', 't', '--json'], { cwd: tmp.dir, env: { DATABASE_URL: env.dbUri.replace('local-test-only', 'wrong') } });
        expect(wrong.code).toBe(4);
        expect(jsonOf(wrong).error.code).toBe('AUTH');
        const u = await makeUser(env, [`SELECT ON ${db}.*`]);
        try {
          const noRepl = await runCli(['--last', await last(env), '--table', 't', '--json', '--allow-public-key-retrieval'], { cwd: tmp.dir, env: { DATABASE_URL: u.uri } });
          expect(noRepl.code, noRepl.err).toBe(4);
          expect(jsonOf(noRepl).error.code).toBe('PRIVILEGE');
        } finally {
          await u.drop();
        }
      });
    } finally {
      tmp.done();
    }
  });

  it('2: the table changed its schema between plan and apply', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const { admin, db } = env;
        await admin.query(`CREATE TABLE ${db}.s (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
        await admin.query(`INSERT INTO ${db}.s VALUES (1, 1)`);
        await fresh(env);
        await admin.query(`UPDATE ${db}.s SET v = 2`);
        const doc = jsonOf(await list(env, ['--last', await last(env), '--table', 's', '--json'], tmp.dir));
        expect((await list(env, ['--last', await last(env), '--table', 's', '--choose', String(numberOf(doc, 'update', 's'))], tmp.dir)).code).toBe(0);
        await admin.query(`ALTER TABLE ${db}.s ADD COLUMN w INT`);
        const r = await runCli(['apply', 'undo.plan.json', '--yes'], { cwd: tmp.dir, env: cliEnv(env) });
        expect(r.code).toBe(2);
        expect(r.err + r.out).toContain('schema-changed');
        const [rows] = await admin.query(`SELECT v FROM ${db}.s`);
        expect(rows).toEqual([{ v: 2 }]);
      });
    } finally {
      tmp.done();
    }
  });

  it('5: the reply to COMMIT is lost: unknown outcome, with the do-not-retry text', async () => {
    const tmp = tempDir();
    const proxy = await startProxy(uri);
    try {
      await withDb(uri, async (env) => {
        const { admin, db } = env;
        await admin.query(`CREATE TABLE ${db}.s (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
        await admin.query(`INSERT INTO ${db}.s VALUES (1, 1)`);
        await fresh(env);
        await admin.query(`UPDATE ${db}.s SET v = 2`);
        const doc = jsonOf(await list(env, ['--last', await last(env), '--table', 's', '--json'], tmp.dir));
        expect((await list(env, ['--last', await last(env), '--table', 's', '--choose', String(numberOf(doc, 'update', 's'))], tmp.dir)).code).toBe(0);
        proxy.onClientData((chunk) => {
          // eslint-disable-next-line no-control-regex
          if (/\u0001COMMIT$/.test(chunk.toString('latin1'))) {
            proxy.dropReplies();
            setTimeout(() => proxy.killClients(), 50);
          }
        });
        const r = await runCli(['apply', 'undo.plan.json', '--yes', '--json'], { cwd: tmp.dir, env: { DATABASE_URL: proxy.uri(env.dbUri) } });
        expect(r.code, r.err + r.out).toBe(5);
        const out = jsonOf(r);
        expect(out).toMatchObject({ ok: false, exitCode: 5, error: { code: 'APPLY_OUTCOME_UNKNOWN' } });
        expect(out.error.message).toContain('Do not run this plan again');
        expect(r.err).toContain('UNKNOWN OUTCOME');
      });
    } finally {
      await proxy.close();
      tmp.done();
    }
  });
});
