// Checks that vendor/zongji is the pinned @vlasky/zongji release plus vendor/zongji/zongji.patch, and nothing else.
//   node scripts/vendor-verify.mjs                 verify
//   node scripts/vendor-verify.mjs --update        rewrite zongji.patch from the vendored tree
//   --vendor <dir>   vendored tree to check (default vendor/zongji)
//   --tarball <file> use this tarball instead of npm pack (its integrity is still checked)
// The expected integrity comes from the committed package-lock.json, never from the network.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const flag = (name) => {
  const i = args.indexOf(name);
  return i >= 0 ? args[i + 1] : undefined;
};
const update = args.includes('--update');
const vendorDir = path.resolve(flag('--vendor') ?? path.join(root, 'vendor/zongji'));
const SKIP = new Set(['zongji.patch', 'UPSTREAM.md']);

const lock = JSON.parse(fs.readFileSync(path.join(root, 'package-lock.json'), 'utf8'));
const entry = lock.packages?.['node_modules/@vlasky/zongji'];
if (!entry?.integrity || !entry.version) {
  console.error('package-lock.json has no @vlasky/zongji entry with an integrity value');
  process.exit(1);
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'vendor-verify-'));
try {
  let tarball = flag('--tarball');
  if (!tarball) {
    const out = execFileSync('npm', ['pack', `@vlasky/zongji@${entry.version}`, '--pack-destination', tmp, '--silent'], { encoding: 'utf8' });
    tarball = path.join(tmp, out.trim().split('\n').pop());
  }
  const [algo, expected] = entry.integrity.split('-');
  const actual = createHash(algo).update(fs.readFileSync(tarball)).digest('base64');
  if (actual !== expected) {
    console.error(`The tarball does not match the integrity in package-lock.json (${algo})`);
    process.exit(1);
  }
  const pristine = path.join(tmp, 'a');
  fs.mkdirSync(pristine);
  execFileSync('tar', ['-xzf', tarball, '-C', pristine, '--strip-components=1']);
  // Only the files that are vendored (the package has more: README, example, tests)
  const vendored = (dir) =>
    fs.readdirSync(dir, { recursive: true, withFileTypes: true })
      .filter((d) => d.isFile() && !SKIP.has(d.name))
      .map((d) => path.relative(dir, path.join(d.parentPath, d.name)));
  const keep = new Set(vendored(vendorDir).filter((f) => fs.existsSync(path.join(pristine, f))));
  for (const f of vendored(pristine)) if (!keep.has(f) && !f.startsWith('node_modules') && /^(index\.|lib\/|LICENSE)/.test(f)) keep.add(f);
  const trim = (dir) => {
    for (const f of vendored(dir)) if (!keep.has(f)) fs.rmSync(path.join(dir, f));
  };
  trim(pristine);

  const patchFile = path.join(vendorDir, 'zongji.patch');
  if (update) {
    const b = path.join(tmp, 'b');
    fs.cpSync(vendorDir, b, { recursive: true, filter: (s) => !SKIP.has(path.basename(s)) });
    let diff = '';
    try {
      execFileSync('git', ['diff', '--no-index', '--no-color', 'a', 'b'], { cwd: tmp, encoding: 'utf8' });
    } catch (e) {
      diff = e.stdout ?? '';
    }
    fs.writeFileSync(patchFile, diff);
    console.log(`wrote ${path.relative(root, patchFile)}`);
    process.exit(0);
  }

  const patched = path.join(tmp, 'p');
  fs.cpSync(pristine, patched, { recursive: true });
  const patch = fs.readFileSync(patchFile, 'utf8');
  if (patch.trim() !== '') {
    try {
      execFileSync('git', ['apply', '-p2', '--directory=p', patchFile], { cwd: tmp, stdio: 'pipe' });
    } catch (e) {
      console.error(`zongji.patch does not apply to the pinned release: ${String(e.stderr ?? e.message).trim()}`);
      process.exit(1);
    }
  }
  const diffs = [];
  const all = new Set([...vendored(patched), ...vendored(vendorDir)]);
  for (const f of [...all].sort()) {
    const x = path.join(patched, f);
    const y = path.join(vendorDir, f);
    if (!fs.existsSync(x) || !fs.existsSync(y) || !fs.readFileSync(x).equals(fs.readFileSync(y))) diffs.push(f);
  }
  if (diffs.length > 0) {
    console.error(`vendor/zongji differs from the pinned release plus zongji.patch in: ${diffs.join(', ')}`);
    process.exit(1);
  }
  console.log(`vendor/zongji equals @vlasky/zongji ${entry.version} plus zongji.patch (${vendored(vendorDir).length} files)`);
} finally {
  fs.rmSync(tmp, { recursive: true, force: true });
}
