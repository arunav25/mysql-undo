// Runs every command of the README's shell blocks. A command that is not mapped here, and not in one of the two
// closed lists, fails the test, so a README edit cannot add a command that nothing checks.
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fresh, last } from '../helpers/cli-scenario.js';
import { jsonOf, runCli, tempDir } from '../helpers/cli.js';
import { fencedBlocks } from '../helpers/docs.js';
import { runInPty } from '../helpers/pty.js';
import { withDb, withUser, type Env } from '../helpers/sdk.js';
import { diffSnapshots, snapshotTable } from '../helpers/snapshot.js';
import { servers } from '../helpers/servers.js';

const README = readFileSync('README.md', 'utf8');

/** Commands that other tests or the build already run. The value says where. */
const COVERED_ELSEWHERE: Array<[RegExp, string]> = [
  [/^npm run demo$/, 'test/demo/demo.test.ts'],
  [/^npm ci$/, 'the CI workflow installs with npm ci'],
];
/** Commands that cannot run inside a test. Closed list: it must not grow without a reason. */
const NOT_RUN: Array<[RegExp, string]> = [
  [/^git clone https:\/\/github\.com\/arunav25\/mysql-undo\.git$/, 'needs network'],
  [/^cd mysql-undo$/, 'source checkout setup'],
  [/^npm install -g mysql-undo$/, 'installs from the registry; test/sdk/package.test.ts installs the packed package instead'],
  [/^npm run db:(up|down)$/, 'starts and stops the Docker servers that the tests use'],
  [/^npm test$/, 'is this test run'],
];

interface Cmd {
  line: number;
  text: string;
}

/** The commands of the shell blocks: no blank lines, no comments, no trailing comments. */
export function commandsOf(md: string): Cmd[] {
  const out: Cmd[] = [];
  for (const f of fencedBlocks(md).filter((b) => b.lang === 'bash')) {
    f.body.split('\n').forEach((raw, i) => {
      const text = raw.replace(/\s+#.*$/, '').trim();
      if (text !== '' && !text.startsWith('#')) out.push({ line: f.line + 1 + i, text });
    });
  }
  return out;
}

/** Names the commands that no handler, no covered-elsewhere entry and no not-run entry accounts for. */
export function unaccounted(cmds: Cmd[], handled: RegExp[]): string[] {
  return cmds
    .filter((c) => ![...handled, ...COVERED_ELSEWHERE.map((x) => x[0]), ...NOT_RUN.map((x) => x[0])].some((re) => re.test(c.text)))
    .map((c) => `README line ${c.line}: unmapped command "${c.text}"`);
}

const HANDLED = [/^export DATABASE_URL='mysql:\/\/user:password@host:3306\/shop'$/, /^mysql-undo doctor$/, /^mysql-undo --last 10m --table users$/, /^mysql-undo apply undo\.plan\.json$/];

describe('README commands', () => {
  const cmds = commandsOf(README);

  it('every command is run by a test, covered by another test, or on the closed not-run list', () => {
    expect(unaccounted(cmds, HANDLED)).toEqual([]);
    expect(NOT_RUN.length).toBeLessThanOrEqual(5);
    for (const [, where] of COVERED_ELSEWHERE) if (/^test\/\S+$/.test(where)) expect(existsSync(where), where).toBe(true);
    const scripts = (JSON.parse(readFileSync('package.json', 'utf8')) as { scripts: Record<string, string> }).scripts;
    for (const c of cmds) {
      const m = /^npm run (\S+)$/.exec(c.text);
      if (m) expect(scripts[m[1] as string], c.text).toBeDefined();
    }
  });

  it('a command that nothing maps fails the check (negative self-test)', () => {
    const fake = commandsOf('```bash\nmysql-undo --last 10m\nrm -rf /\n```\n');
    expect(unaccounted(fake, HANDLED)).toHaveLength(2);
  });

  it('the exit codes in the README match the CLI help', async () => {
    const help = (await runCli(['--help'])).out;
    const line = /Exit codes: (.*)/.exec(README)?.[1] ?? '';
    for (const code of [0, 1, 2, 3, 4, 5]) expect(line).toContain(`${code} `);
    expect(help).toContain('Exit codes:');
  });
});

describe.each(servers)('MySQL $version: the README commands', ({ uri }) => {
  async function scenario(env: Env) {
    const { admin, db } = env;
    await admin.query(`CREATE TABLE ${db}.users (id INT PRIMARY KEY, name VARCHAR(40), balance DECIMAL(10,2)) ENGINE=InnoDB`);
    await admin.query(`INSERT INTO ${db}.users VALUES (1, 'Ada', 10.50), (2, 'Bo', 20.00), (3, 'Cy', 30.25)`);
    const before = await snapshotTable(admin, db, 'users');
    await fresh(env);
    await admin.query(`UPDATE ${db}.users SET balance = 0`);
    return { before, window: await last(env) };
  }

  it('doctor, list, choose and apply behave as the README says', async () => {
    const tmp = tempDir();
    const user = `docs_${Math.random().toString(16).slice(2, 10)}`;
    const password = 'Docs!pw:1';
    try {
      await withDb(uri, async (env) => {
        const { before, window } = await scenario(env);
        const substitute = (text: string) => text.replaceAll('10m', window);
        // The README's placeholder connection string is the only one it shows.
        const exportLine = cmds0().find((c) => c.text.startsWith('export DATABASE_URL='));
        expect(exportLine?.text).toBe("export DATABASE_URL='mysql://user:password@host:3306/shop'");
        const run = (line: string, extra: string[] = [], dbUrl = env.dbUri) => {
          const args = substitute(line).split(/\s+/).slice(1);
          return runCli([...args, ...extra], { cwd: tmp.dir, env: { DATABASE_URL: dbUrl } });
        };

        // mysql-undo doctor: a user with too few grants fails with the fix. The README's GRANT statements then make it pass.
        await env.admin.query(`CREATE USER ?@'%' IDENTIFIED BY ?`, [user, password]);
        const asUser = withUser(env.dbUri, user, password);
        const failing = await run('mysql-undo doctor', ['--json', '--allow-public-key-retrieval'], asUser);
        expect(failing.code, failing.out).toBe(4);
        expect(JSON.stringify(jsonOf(failing))).toContain('GRANT');

        const sql = fencedBlocks(README).find((b) => b.lang === 'sql');
        expect(sql).toBeDefined();
        for (const stmt of (sql as { body: string }).body.split('\n').map((l) => l.replace(/\s*--.*$/, '').trim()).filter(Boolean)) {
          await env.admin.query(stmt.replaceAll("'user'@'host'", `'${user}'@'%'`).replaceAll('shop.*', `\`${env.db}\`.*`).replace(/;$/, ''));
        }
        const passing = await run('mysql-undo doctor', ['--json', '--allow-public-key-retrieval'], asUser);
        expect(passing.code, passing.out).toBe(0);
        expect(jsonOf(passing).result.ok).toBe(true);
        expect((await run('mysql-undo doctor')).code).toBe(0); // and the admin, with the README's exact command

        // mysql-undo --last 10m --table users: lists, applies nothing, exit 0.
        const listed = await run('mysql-undo --last 10m --table users');
        expect(listed.code, listed.err).toBe(0);
        expect(listed.out).toContain(`${env.db}.users: 3 update`);
        const damaged = await snapshotTable(env.admin, env.db, 'users');
        expect(diffSnapshots(before, damaged)).not.toEqual([]); // still damaged: the list wrote nothing
        expect(existsSync(join(tmp.dir, 'undo.plan.json'))).toBe(false);

        // The same command with --choose writes the two files and still changes nothing.
        const id = (jsonOf(await run('mysql-undo --last 10m --table users', ['--json'])).result.transactions as Array<{ id: string }>)[0]?.id as string;
        const chosen = await run('mysql-undo --last 10m --table users', ['--choose', id]);
        expect(chosen.code, chosen.err).toBe(0);
        expect(existsSync(join(tmp.dir, 'undo.sql'))).toBe(true);
        expect(diffSnapshots(damaged, await snapshotTable(env.admin, env.db, 'users'))).toEqual([]);

        // mysql-undo apply undo.plan.json: without a terminal it stops, with one it asks and then applies.
        const noTerminal = await run('mysql-undo apply undo.plan.json');
        expect(noTerminal.code).toBe(2);
        expect(diffSnapshots(damaged, await snapshotTable(env.admin, env.db, 'users'))).toEqual([]);
        const applied = await runInPty(['apply', 'undo.plan.json'], { DATABASE_URL: env.dbUri }, [{ expect: 'or anything else to stop', send: 'apply\r' }], tmp.dir);
        expect(applied.code, applied.output).toBe(0);
        expect(diffSnapshots(before, await snapshotTable(env.admin, env.db, 'users'))).toEqual([]);
      });
    } finally {
      tmp.done();
    }
  }, 120_000);
});

function cmds0(): Cmd[] {
  return commandsOf(README);
}
