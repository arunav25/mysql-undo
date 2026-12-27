import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';

function filesUnder(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? filesUnder(join(dir, e.name)) : [relative('.', join(dir, e.name))]));
}

interface Pkg { dependencies: Record<string, string>; devDependencies: Record<string, string>; files: string[] }

it('zongji is vendored: not a runtime dependency, shipped in the package, pinned for the spike only', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as Pkg;
  expect(pkg.dependencies['@vlasky/zongji']).toBeUndefined();
  expect(pkg.devDependencies['@vlasky/zongji']).toBe('0.9.0');
  expect(pkg.dependencies['iconv-lite']).toBe('0.7.2');
  expect(pkg.dependencies.mysql2).toBeDefined();
  expect(pkg.files).toContain('vendor/zongji');
});

// Run in the installed project: decode a real binlog range with the package's own reader.
const SCRIPT = `
import { createUndo } from 'mysql-undo';
const undo = createUndo({ uri: process.env.UNDO_TEST_URI });
const found = await undo.find({ table: 't', since: new Date(Number(process.env.UNDO_TEST_SINCE)) });
const rows = found.transactions.flatMap((t) => t.changes.map((c) => c.before));
console.log(JSON.stringify({ rows, unproven: found.transactions.flatMap((t) => t.unproven) }));
await undo.close();
`;

it('a package installed from the tarball in an empty project uses the patched reader', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'undo-pack-'));
  const out = mkdtempSync(join(tmpdir(), 'undo-tgz-'));
  try {
    execFileSync('npm', ['run', 'build'], { stdio: 'pipe' });
    const tgz = execFileSync('npm', ['pack', '--pack-destination', out, '--silent'], { encoding: 'utf8' }).trim().split('\n').pop() as string;
    const listing = execFileSync('tar', ['-tzf', join(out, tgz)], { encoding: 'utf8' });
    for (const f of ['package/vendor/zongji/index.js', 'package/vendor/zongji/LICENSE', 'package/vendor/zongji/UPSTREAM.md', 'package/vendor/zongji/zongji.patch', 'package/vendor/zongji/lib/common.js', 'package/dist/reader/zongji-reader.js']) {
      expect(listing, f).toContain(f);
    }
    // The tarball holds exactly what users need: the build, the vendored reader, the package file, the README and the license.
    const packed = listing.split('\n').filter((l) => l !== '' && !l.endsWith('/')).map((l) => l.replace(/^package\//, '')).sort();
    const vendored = execFileSync('git', ['ls-files', 'vendor/zongji'], { encoding: 'utf8' }).split('\n').filter(Boolean);
    const expected = [...filesUnder('dist'), ...vendored, 'package.json', 'README.md', 'LICENSE'].sort();
    expect(packed.filter((f) => !expected.includes(f)), 'in the tarball but not expected').toEqual([]);
    expect(expected.filter((f) => !packed.includes(f)), 'expected but not in the tarball').toEqual([]);
    expect(packed.filter((f) => /(^|\/)(\.env|node_modules|spike|test|docs|scripts|src)(\/|$)|\.(pem|key|tgz)$|undo\.(sql|plan\.json)$/.test(f))).toEqual([]);
    expect(packed.filter((f) => f.endsWith('.map'))).toEqual([]);

    writeFileSync(join(dir, 'package.json'), '{"name":"probe","private":true,"type":"module"}');
    execFileSync('npm', ['install', '--no-audit', '--no-fund', join(out, tgz)], { cwd: dir, stdio: 'pipe' });
    writeFileSync(join(dir, 'probe.mjs'), SCRIPT);

    const printed = execFileSync(process.execPath, ['--input-type=module', '-e', "import { createUndo, UndoError, parsePlan, serializePlan, writePlanFile } from 'mysql-undo'; console.log(typeof createUndo, typeof UndoError, typeof parsePlan, typeof serializePlan, typeof writePlanFile, typeof createUndo({ uri: 'mysql://u:p@h/d' }).plan);"], { cwd: dir, encoding: 'utf8' });
    expect(printed.trim()).toBe('function function function function function function');

    // The command: linked in .bin, executable, with the shebang; every command answers --help without a database.
    const bin = join(dir, 'node_modules/.bin/mysql-undo');
    expect(existsSync(bin)).toBe(true);
    expect(statSync(bin).mode & 0o111).not.toBe(0);
    expect(readFileSync(join(dir, 'node_modules/mysql-undo/dist/cli/bin.js'), 'utf8').split('\n')[0]).toBe('#!/usr/bin/env node');
    const bare = { PATH: process.env.PATH ?? '', HOME: dir };
    for (const args of [['--help'], ['apply', '--help'], ['doctor', '--help'], ['--version']]) {
      const out = execFileSync(bin, args, { cwd: dir, encoding: 'utf8', env: bare });
      expect(out.length, args.join(' ')).toBeGreaterThan(0);
    }
    expect(execFileSync(bin, ['--help'], { cwd: dir, encoding: 'utf8', env: bare })).toContain('Exit codes:');

    // The registry zongji is not installed; the reader is the vendored copy inside the package.
    expect(existsSync(join(dir, 'node_modules/@vlasky'))).toBe(false);
    expect(existsSync(join(dir, 'node_modules/mysql-undo/vendor/zongji/index.js'))).toBe(true);
    expect(existsSync(join(dir, 'node_modules/iconv-lite/package.json'))).toBe(true);
    expect(readFileSync(join(dir, 'node_modules/mysql-undo/dist/reader/zongji-reader.js'), 'utf8')).toContain('../../vendor/zongji/index.js');
    expect(readFileSync(join(dir, 'node_modules/mysql-undo/vendor/zongji/lib/common.js'), 'utf8')).toContain('mysql-undo patch');

    // A real binlog range, read by the installed package. Stock zongji gives labels and 1900 here; the patched reader
    // gives the stored index and mask, YEAR 0 for 0000, and the stored bytes of latin1 text.
    for (const { uri } of servers) {
      await withDb(uri, async (env) => {
        const { admin, db } = env;
        await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, e ENUM('a,b','c''d') NULL, s SET('x','y') NULL, y YEAR NULL, l VARCHAR(9) CHARACTER SET latin1 NULL, j JSON NULL) ENGINE=InnoDB`);
        const since = await env.cleanWindow();
        await admin.query(`INSERT INTO ${db}.t VALUES (1, 'c''d', 'x,y', 0, _latin1 X'e980', CAST('{"a": 0.5}' AS JSON))`);
        const stdout = execFileSync(process.execPath, ['probe.mjs'], { cwd: dir, encoding: 'utf8', env: { ...process.env, UNDO_TEST_URI: env.dbUri, UNDO_TEST_SINCE: String(since.getTime()) } });
        const got = JSON.parse(stdout) as { rows: Array<Record<string, unknown>>; unproven: unknown[] };
        // Row images of the INSERT: only `after`; `before` is null, so read the after image through a second probe.
        expect(got.unproven).toEqual([]);
        expect(got.rows).toEqual([null]);
        await admin.query(`UPDATE ${db}.t SET e = NULL, s = NULL, y = NULL, l = NULL, j = NULL`);
        const stdout2 = execFileSync(process.execPath, ['probe.mjs'], { cwd: dir, encoding: 'utf8', env: { ...process.env, UNDO_TEST_URI: env.dbUri, UNDO_TEST_SINCE: String(since.getTime()) } });
        const rows = (JSON.parse(stdout2) as { rows: Array<Record<string, unknown> | null> }).rows;
        expect(rows[1]).toEqual({ id: 1, e: 2, s: '3', y: 0, l: { type: 'Buffer', data: [0xe9, 0x80] }, j: '{"a": 0.5}' });
      });
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(out, { recursive: true, force: true });
  }
}, 240_000);
