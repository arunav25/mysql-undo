// vendor/zongji must be the pinned release plus zongji.patch and nothing else (needs the npm registry or a warm cache).
import { spawnSync } from 'node:child_process';
import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

const run = (...args: string[]) => spawnSync(process.execPath, ['scripts/vendor-verify.mjs', ...args], { encoding: 'utf8' });

describe('vendor:verify', () => {
  const dirs: string[] = [];
  const tmp = () => {
    const d = mkdtempSync(join(tmpdir(), 'vendor-test-'));
    dirs.push(d);
    return d;
  };

  it('passes on the committed tree', () => {
    const r = run();
    expect(r.stderr).toBe('');
    expect(r.status).toBe(0);
    expect(r.stdout).toMatch(/equals @vlasky\/zongji 0\.9\.0 plus zongji\.patch/);
  }, 120_000);

  it('fails, naming the file, when the vendored code is edited without the patch', () => {
    const copy = join(tmp(), 'zongji');
    cpSync('vendor/zongji', copy, { recursive: true });
    const file = join(copy, 'lib/common.js');
    writeFileSync(file, readFileSync(file, 'utf8').replace('rawValues.year && raw === 0', 'rawValues.year && raw === 1'));
    const r = run('--vendor', copy);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('lib/common.js');
  }, 120_000);

  it('fails when the patch no longer applies, or a vendored file has no source in the release', () => {
    const copy = join(tmp(), 'zongji');
    cpSync('vendor/zongji', copy, { recursive: true });
    writeFileSync(join(copy, 'zongji.patch'), readFileSync(join(copy, 'zongji.patch'), 'utf8').replace('rawValues.json', 'rawValues.jsonX'));
    expect(run('--vendor', copy).status).toBe(1);
    const extra = join(tmp(), 'zongji');
    cpSync('vendor/zongji', extra, { recursive: true });
    writeFileSync(join(extra, 'lib/extra.js'), 'export {};\n');
    const r = run('--vendor', extra);
    expect(r.status).toBe(1);
    expect(r.stderr).toContain('lib/extra.js');
  }, 120_000);

  it('rejects a tarball that is not the one in package-lock.json', () => {
    const dir = tmp();
    writeFileSync(join(dir, 'fake.tgz'), 'not the release');
    const r = run('--tarball', join(dir, 'fake.tgz'));
    expect(r.status).toBe(1);
    expect(r.stderr).toMatch(/integrity/);
  });

  afterAll(() => {
    for (const d of dirs) rmSync(d, { recursive: true, force: true });
  });
});
