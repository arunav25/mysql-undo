// Compiles the README's SDK examples against the installed package (through its exports map, not src) and runs them
// against the real servers: a preview, the plan-file round trip, and a refused apply after a row changed.
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fresh, last } from '../helpers/cli-scenario.js';
import { fencedBlocks } from '../helpers/docs.js';
import { withDb, type Env } from '../helpers/sdk.js';
import { diffSnapshots, snapshotTable } from '../helpers/snapshot.js';
import { servers } from '../helpers/servers.js';

const README = readFileSync('README.md', 'utf8');
const TSC = resolve('node_modules/typescript/bin/tsc');
const TYPES = resolve('node_modules/@types');

interface Example {
  id: string;
  source: string;
}
const examples: Example[] = fencedBlocks(README)
  .filter((b) => b.lang === 'ts')
  .map((b) => ({ id: /^\/\/ example: ([\w-]+)/.exec(b.body)?.[1] ?? '', source: b.body }));

let root = '';
let project = '';

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), 'undo-readme-'));
  const tgzDir = join(root, 'tgz');
  project = join(root, 'project');
  mkdirSync(tgzDir);
  mkdirSync(project);
  const tgz = execFileSync('npm', ['pack', '--pack-destination', tgzDir, '--silent'], { encoding: 'utf8' }).trim().split('\n').pop() as string;
  writeFileSync(join(project, 'package.json'), '{"name":"readme-probe","private":true,"type":"module"}');
  execFileSync('npm', ['install', '--no-audit', '--no-fund', join(tgzDir, tgz)], { cwd: project, stdio: 'pipe' });
}, 120_000);

afterAll(() => rmSync(root, { recursive: true, force: true }));

describe('README SDK examples', () => {
  it('has the examples the README text refers to, each with an id', () => {
    expect(examples.map((e) => e.id)).toEqual(['preview', 'write-plan', 'apply-plan']);
  });

  it('compile with strict TypeScript against the installed package', () => {
    mkdirSync(join(project, 'src'));
    for (const e of examples) {
      expect(e.source.match(/'10m'/g) ?? [], e.id).toHaveLength(e.id === 'apply-plan' ? 0 : 1);
      writeFileSync(join(project, 'src', `${e.id}.mts`), e.source.replace("'10m'", "process.env.UNDO_WINDOW!"));
    }
    execFileSync(
      process.execPath,
      [TSC, '--module', 'nodenext', '--moduleResolution', 'nodenext', '--target', 'es2023', '--strict', '--skipLibCheck', '--typeRoots', TYPES, '--types', 'node', '--outDir', 'out', ...examples.map((e) => `src/${e.id}.mts`)],
      { cwd: project, stdio: 'pipe' },
    );
    for (const e of examples) expect(existsSync(join(project, 'out', `${e.id}.mjs`)), e.id).toBe(true);
  }, 120_000);
});

function exec(id: string, env: Env, cwd: string, window: string): string {
  mkdirSync(cwd, { recursive: true });
  return execFileSync(process.execPath, [join(project, 'out', `${id}.mjs`)], {
    cwd,
    encoding: 'utf8',
    env: { PATH: process.env.PATH ?? '', HOME: cwd, DATABASE_URL: env.dbUri, UNDO_WINDOW: window },
  });
}

describe.each(servers)('MySQL $version: the README SDK examples run', ({ uri }) => {
  async function damage(env: Env) {
    const { admin, db } = env;
    await admin.query(`CREATE TABLE ${db}.users (id INT PRIMARY KEY, name VARCHAR(40), balance DECIMAL(10,2)) ENGINE=InnoDB`);
    await admin.query(`INSERT INTO ${db}.users VALUES (1, 'Ada', 10.50), (2, 'Bo', 20.00), (3, 'Cy', 30.25)`);
    const before = await snapshotTable(admin, db, 'users');
    await fresh(env);
    await admin.query(`UPDATE ${db}.users SET balance = 0`);
    return { before, window: await last(env) };
  }

  it('preview prints the undo SQL and writes nothing; write-plan and apply-plan restore the table exactly', async () => {
    await withDb(uri, async (env) => {
      const { before, window } = await damage(env);
      const damaged = await snapshotTable(env.admin, env.db, 'users');
      const dir = join(root, `a-${env.db}`);

      const printed = exec('preview', env, dir, window);
      expect(printed).toContain('UPDATE');
      expect(printed).toContain('COMMIT');
      expect(existsSync(join(dir, 'undo.plan.json'))).toBe(false);
      expect(diffSnapshots(damaged, await snapshotTable(env.admin, env.db, 'users'))).toEqual([]);

      expect(exec('write-plan', env, dir, window)).toContain('Review undo.sql');
      expect(existsSync(join(dir, 'undo.sql'))).toBe(true);
      expect(existsSync(join(dir, 'undo.plan.json'))).toBe(true);
      expect(diffSnapshots(damaged, await snapshotTable(env.admin, env.db, 'users'))).toEqual([]);

      const applied = exec('apply-plan', env, dir, window);
      expect(applied).toContain('committed');
      expect(diffSnapshots(before, await snapshotTable(env.admin, env.db, 'users'))).toEqual([]);
    });
  }, 120_000);

  it('apply-plan reports ApplyRefusedError and writes nothing when a row changed after the plan', async () => {
    await withDb(uri, async (env) => {
      const { window } = await damage(env);
      const dir = join(root, `b-${env.db}`);
      exec('write-plan', env, dir, window);
      await env.admin.query(`UPDATE ${env.db}.users SET balance = 5 WHERE id = 1`);
      const edited = await snapshotTable(env.admin, env.db, 'users');

      const out = exec('apply-plan', env, dir, window);
      expect(out).toContain('APPLY_REFUSED');
      expect(out).toContain('conflict');
      expect(out).toContain('Nothing was written.');
      expect(diffSnapshots(edited, await snapshotTable(env.admin, env.db, 'users'))).toEqual([]);
    });
  }, 120_000);
});
