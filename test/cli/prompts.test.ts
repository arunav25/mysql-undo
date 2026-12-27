import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { damagedS, cliEnv, list, last } from '../helpers/cli-scenario.js';
import { runCli, tempDir } from '../helpers/cli.js';
import { runInPty } from '../helpers/pty.js';
import { editPlanFile } from '../helpers/apply.js';
import { snapshotAll, expectSame } from '../helpers/plan.js';
import { withDb } from '../helpers/sdk.js';
import { servers } from '../helpers/servers.js';

it('the pseudo-terminal helper gives the binary a terminal (this fails, not skips, when it does not)', async () => {
  const r = await runInPty(['--help'], {}, []);
  expect(r.code).toBe(0);
  const probe = await new Promise<string>((res) => {
    void import('node:child_process').then(({ execFile }) => execFile('script', ['-qec', 'test -t 0 && echo tty', '/dev/null'], (_e, out) => res(out)));
  });
  expect(probe).toContain('tty');
});

describe.each(servers)('MySQL $version: apply asks first', ({ uri }) => {
  async function prepare(env: Parameters<Parameters<typeof withDb>[1]>[0], dir: string) {
    const n = await damagedS(env, dir);
    const before = await snapshotAll(env);
    const r = await list(env, ['--last', await last(env), '--table', 's', '--choose', String(n)], dir);
    expect(r.code, r.err).toBe(0);
    return before;
  }

  it('typing "apply" applies; anything else stops with exit 2 and no change', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        await prepare(env, tmp.dir);
        const damaged = await snapshotAll(env);
        for (const answer of ['', 'y', 'APPLY', 'no']) {
          const r = await runInPty(['apply', 'undo.plan.json'], { DATABASE_URL: env.dbUri }, [{ expect: 'or anything else to stop', send: `${answer}\r` }], tmp.dir);
          expect(r.code, `answer "${answer}"\n${r.output}`).toBe(2);
          expect(r.output).toContain('Stopped. Nothing was written.');
          expectSame(await snapshotAll(env), damaged);
        }
        const ok = await runInPty(['apply', 'undo.plan.json'], { DATABASE_URL: env.dbUri }, [{ expect: 'or anything else to stop', send: 'apply\r' }], tmp.dir);
        expect(ok.code, ok.output).toBe(0);
        // What apply will change is on screen before the question.
        const at = (s: string) => ok.output.indexOf(s);
        expect(at('server identity')).toBeGreaterThan(-1);
        expect(at('This will change')).toBeGreaterThan(at('server identity'));
        expect(at('s: 0 insert, 2 update, 0 delete')).toBeGreaterThan(at('This will change'));
        expect(at('Type "apply"')).toBeGreaterThan(at('s: 0 insert, 2 update, 0 delete'));
        const [rows] = await env.admin.query(`SELECT v FROM ${env.db}.s ORDER BY id`);
        expect(rows).toEqual([{ v: 1 }, { v: 2 }]);
      });
    } finally {
      tmp.done();
    }
  });

  it('without a terminal and without --yes it refuses at once, even with stdin open and never closed', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        await prepare(env, tmp.dir);
        const damaged = await snapshotAll(env);
        const r = await runCli(['apply', 'undo.plan.json'], { cwd: tmp.dir, env: cliEnv(env), keepStdinOpen: true, timeoutMs: 15_000 });
        expect(r.code).toBe(2);
        expect(r.ms).toBeLessThan(5000);
        expect(r.err).toContain('no terminal and no --yes');
        expectSame(await snapshotAll(env), damaged);
        // The same without a reachable database: the refusal does not depend on one.
        const r2 = await runCli(['apply', 'undo.plan.json', '--json'], { cwd: tmp.dir, env: { DATABASE_URL: 'mysql://u:not-a-real-pw-77@127.0.0.1:1/x' }, keepStdinOpen: true, timeoutMs: 15_000 });
        expect(r2.code).toBe(2);
        expect(JSON.parse(r2.out).error.code).toBe('NO_TERMINAL');
      });
    } finally {
      tmp.done();
    }
  });

  it('--yes skips only the question: a changed row, an edited value and a forged checksum still refuse', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        await prepare(env, tmp.dir);
        const planPath = join(tmp.dir, 'undo.plan.json');
        const text = readFileSync(planPath, 'utf8');

        // A plan whose "current row" image was edited, with a recomputed valid checksum: the live check refuses it.
        // (An edited target image would be written as it is: the plan file is executable authority, see docs/SDK.md.)
        writeFileSync(join(tmp.dir, 'forged.json'), editPlanFile(text, (p) => { p.operations[0].expect.v = 4242; }));
        // An edit without fixing the checksum.
        writeFileSync(join(tmp.dir, 'tampered.json'), text.replace('"v":11', '"v":77'));
        const damaged = await snapshotAll(env);
        for (const f of ['forged.json', 'tampered.json']) {
          const r = await runCli(['apply', f, '--yes'], { cwd: tmp.dir, env: cliEnv(env) });
          expect(r.code, `${f}\n${r.err}`).toBe(2);
          expectSame(await snapshotAll(env), damaged);
        }
        await env.admin.query(`UPDATE ${env.db}.s SET v = 500 WHERE id = 1`);
        const changed = await snapshotAll(env);
        const r = await runCli(['apply', 'undo.plan.json', '--yes'], { cwd: tmp.dir, env: cliEnv(env) });
        expect(r.code).toBe(2);
        expectSame(await snapshotAll(env), changed);
      });
    } finally {
      tmp.done();
    }
  });

  it('a typed password is not echoed and is not in the output', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const u = new URL(env.dbUri);
        const r = await runInPty(['doctor', '--password-prompt', '--host', u.hostname, '--port', u.port, '--user', 'root', '--database', env.db], {}, [{ expect: 'Password:', send: 'local-test-only\r' }], tmp.dir);
        expect(r.code, r.output).toBeLessThanOrEqual(2);
        expect(r.output).not.toContain('local-test-only');
        expect(r.output).toContain('log_bin');
      });
    } finally {
      tmp.done();
    }
  });
});
