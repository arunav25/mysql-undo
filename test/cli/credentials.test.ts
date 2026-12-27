import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { damagedS, list, last } from '../helpers/cli-scenario.js';
import { runCli, tempDir, type CliResult } from '../helpers/cli.js';
import { runInPty } from '../helpers/pty.js';
import { makeUser, withDb, withUser } from '../helpers/sdk.js';
import { servers } from '../helpers/servers.js';

const CANARY = 'Zq9@:/?#%&=+ cAnArY!';
const forms = (p: string) => [p, encodeURIComponent(p), encodeURI(p), Buffer.from(p).toString('base64'), 'Zq9@:/?#%&=+', 'cAnArY'];

function leaks(buffers: Buffer[], secrets: string[]): string[] {
  return secrets.filter((s) => buffers.some((b) => b.includes(Buffer.from(s))));
}
const all = (r: CliResult) => [r.stdout, r.stderr];

describe.each(servers)('MySQL $version: the password never appears', ({ uri }) => {
  it('list, apply and doctor: success, wrong password, unreachable host, bad URL, --password, --debug, prompt', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const { db } = env;
        const n = await damagedS(env, tmp.dir);
        const user = await makeUser(env, [`REPLICATION SLAVE, REPLICATION CLIENT ON *.*`, `SELECT, INSERT, UPDATE, DELETE ON ${db}.*`], CANARY);
        try {
          const url = new URL(user.uri);
          const flags = ['--host', url.hostname, '--port', url.port, '--user', user.user, '--database', db, '--allow-public-key-retrieval'];
          const wrong = withUser(env.dbUri, user.user, `${CANARY}-wrong`);
          const unreachable = `mysql://${user.user}:${encodeURIComponent(CANARY)}@127.0.0.1:1/${db}`;
          const malformed = `mysql://${user.user}:${CANARY}@host:notaport/${db}`;
          const bareFlags = ['--allow-public-key-retrieval'];
          const runs: Array<{ name: string; args: string[]; env: Record<string, string>; secrets: string[] }> = [];
          const cmds = [['--last', await last(env), '--table', 's', '--choose', String(n), '--out-dir', tmp.dir], ['doctor'], ['apply', 'nothing.json', '--yes']];
          for (const c of cmds) {
            runs.push({ name: 'url', args: [...c, ...bareFlags], env: { DATABASE_URL: user.uri }, secrets: forms(CANARY) });
            runs.push({ name: 'url json debug', args: [...c, ...bareFlags, '--json', '--debug'], env: { DATABASE_URL: user.uri }, secrets: forms(CANARY) });
            runs.push({ name: 'flag', args: [...c, ...flags, '--password', CANARY], env: {}, secrets: forms(CANARY) });
            runs.push({ name: 'wrong', args: [...c, ...bareFlags, '--debug'], env: { DATABASE_URL: wrong }, secrets: forms(`${CANARY}-wrong`) });
            runs.push({ name: 'unreachable', args: [...c, '--debug'], env: { DATABASE_URL: unreachable }, secrets: forms(CANARY) });
            runs.push({ name: 'malformed', args: [...c, '--debug'], env: { DATABASE_URL: malformed }, secrets: forms(CANARY) });
          }
          for (const r of runs) {
            const res = await runCli(r.args, { cwd: tmp.dir, env: r.env });
            expect(leaks(all(res), r.secrets), `${r.name}: ${r.args.join(' ').replaceAll(CANARY, '<canary>')}\n${res.err}`).toEqual([]);
          }
          // The failures are failures, not silent successes.
          expect((await runCli(['doctor', ...bareFlags], { env: { DATABASE_URL: wrong } })).code).toBe(4);
          expect((await runCli(['doctor'], { env: { DATABASE_URL: malformed } })).code).toBe(3);
          expect((await runCli(['doctor', ...bareFlags], { env: { DATABASE_URL: user.uri } })).code).toBe(0);

          // --password warns on stderr, and the warning does not hold the password.
          const warned = await runCli(['doctor', ...flags, '--password', CANARY], { env: {} });
          expect(warned.err).toContain('--password is visible in process lists');
          expect(warned.code).toBe(0);

          // The prompt.
          const prompted = await runInPty(['doctor', ...flags, '--password-prompt'], {}, [{ expect: 'Password:', send: `${CANARY}\r` }], tmp.dir);
          expect(prompted.code, prompted.output).toBe(0);
          expect(leaks([Buffer.from(prompted.output)], [CANARY, encodeURIComponent(CANARY)])).toEqual([]);

          // Files written by the run hold no password either.
          for (const f of readdirSync(tmp.dir)) expect(leaks([readFileSync(join(tmp.dir, f))], forms(CANARY)), f).toEqual([]);
          expect(readdirSync(tmp.dir)).toContain('undo.plan.json');
        } finally {
          await user.drop();
        }
      });
    } finally {
      tmp.done();
    }
  });

  it('--password-prompt without a terminal is a usage error', async () => {
    const r = await runCli(['doctor', '--host', '127.0.0.1', '--user', 'u', '--password-prompt']);
    expect(r.code).toBe(3);
    expect(r.err).toContain('needs a terminal');
  });

  it('listing with a plain DATABASE_URL still works', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        await damagedS(env, tmp.dir);
        expect((await list(env, ['--last', await last(env), '--table', 's'], tmp.dir)).code).toBe(0);
      });
    } finally {
      tmp.done();
    }
  });
});
