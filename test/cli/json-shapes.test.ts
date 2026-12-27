import { describe, expect, it } from 'vitest';
import { cliEnv, damagedS, list, last } from '../helpers/cli-scenario.js';
import { jsonOf, runCli, tempDir, type CliResult } from '../helpers/cli.js';
import { withDb } from '../helpers/sdk.js';
import { servers } from '../helpers/servers.js';

const UNREACHABLE = 'mysql://u:not-a-real-pw-77@127.0.0.1:1/db';

/** stdout is exactly one JSON document and nothing else. */
function oneDocument(r: CliResult): Record<string, any> { // eslint-disable-line @typescript-eslint/no-explicit-any
  expect(r.out.endsWith('\n')).toBe(true);
  const doc = JSON.parse(r.out) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  expect(JSON.stringify(doc).length).toBeGreaterThan(10);
  expect(doc.exitCode).toBe(r.code);
  expect(doc.ok).toBe(r.code === 0);
  expect(Array.isArray(doc.warnings)).toBe(true);
  return doc;
}

describe('--json on every command, without a database', () => {
  it('usage errors and connection errors are one JSON document with the documented shape', async () => {
    for (const [args, command, code, errCode] of [
      [['--last', 'soon', '--json'], 'list', 3, 'USAGE'],
      [['apply', '--json'], 'apply', 3, 'USAGE'],
      [['doctor', '--bogus', '--json'], 'doctor', 3, 'USAGE'],
      [['--last', '10m', '--json'], 'list', 4, 'CONNECT'],
      [['doctor', '--json'], 'doctor', 4, 'CONNECT'],
    ] as const) {
      const r = await runCli([...args], { env: { DATABASE_URL: UNREACHABLE } });
      const doc = oneDocument(r);
      expect(r.code).toBe(code);
      expect(doc).toMatchObject({ command, exitCode: code, error: { code: errCode } });
      expect(Object.keys(doc.error).sort()).toEqual(['code', 'hint', 'message']);
    }
  });

  it('--help and --version answer without a database', async () => {
    for (const args of [['--help'], ['apply', '--help'], ['doctor', '--help'], ['--version']]) {
      const r = await runCli(args);
      expect(r.code, args.join(' ')).toBe(0);
      expect(r.out.length).toBeGreaterThan(0);
    }
    const help = (await runCli(['--help'])).out;
    for (const code of ['0 ', '1 ', '2 ', '3 ', '4 ', '5 ']) expect(help).toContain(`  ${code}`);
  });
});

describe.each(servers)('MySQL $version: JSON shapes', ({ uri }) => {
  it('list, apply and doctor: success and refusal', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const n = await damagedS(env, tmp.dir);
        const listed = await list(env, ['--last', await last(env), '--table', 's', '--choose', String(n), '--json'], tmp.dir);
        expect(listed.code, listed.err).toBe(0);
        const doc = oneDocument(listed);
        expect(doc.command).toBe('list');
        expect(Object.keys(doc.result).sort()).toEqual(['chosen', 'complete', 'files', 'plan', 'refusedTables', 'transactions', 'window', 'withheld']);
        expect(doc.result.files).toEqual({ sql: 'undo.sql', plan: 'undo.plan.json', mode: '0600' });
        expect(doc.result.plan.applicable).toBe(true);

        const doctor = oneDocument(await runCli(['doctor', '--json'], { env: cliEnv(env) }));
        expect(doctor.command).toBe('doctor');
        expect(Object.keys(doctor.result).sort()).toEqual(['account', 'checks', 'ok', 'schema', 'serverVersion']);

        const refused = await runCli(['apply', 'undo.plan.json', '--json'], { cwd: tmp.dir, env: cliEnv(env) });
        expect(refused.code).toBe(2);
        expect(oneDocument(refused).error.code).toBe('NO_TERMINAL');

        await env.admin.query(`UPDATE ${env.db}.s SET v = 0`);
        const conflict = await runCli(['apply', 'undo.plan.json', '--yes', '--json'], { cwd: tmp.dir, env: cliEnv(env) });
        const c = oneDocument(conflict);
        expect(conflict.code).toBe(2);
        expect(c.error.code).toBe('APPLY_REFUSED');
        expect(c.error.details.conflicts.length + c.error.details.reasons.length).toBeGreaterThan(0);
        expect(c.result).toBeDefined();
      });
    } finally {
      tmp.done();
    }
  });

  it('apply --yes success: committed, with the counts', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const n = await damagedS(env, tmp.dir);
        await list(env, ['--last', await last(env), '--table', 's', '--choose', String(n)], tmp.dir);
        const r = await runCli(['apply', 'undo.plan.json', '--yes', '--json'], { cwd: tmp.dir, env: cliEnv(env) });
        expect(r.code, r.err).toBe(0);
        const doc = oneDocument(r);
        expect(doc.result).toMatchObject({ status: 'committed', rows: { insert: 0, update: 2, delete: 0 } });
        expect(jsonOf(r).command).toBe('apply');
        // Prompts and progress are on stderr, never in the JSON.
        expect(r.err).toContain('Applied.');
      });
    } finally {
      tmp.done();
    }
  });
});
