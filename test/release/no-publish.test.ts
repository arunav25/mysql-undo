import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

function filesUnder(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir).flatMap((n) => {
    const p = join(dir, n);
    return statSync(p).isDirectory() ? filesUnder(p) : [p];
  });
}

describe('publishing stays a maintainer step', () => {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { private?: boolean; version: string; scripts: Record<string, string>; repository?: unknown; bugs?: unknown; homepage?: string };

  it('package.json can be published, and the lock file has the same version', () => {
    expect(pkg.private).toBeUndefined();
    expect(pkg.version).toMatch(/^[0-9]+\.[0-9]+\.[0-9]+$/);
    const lock = JSON.parse(readFileSync('package-lock.json', 'utf8')) as { version: string; packages: Record<string, { version?: string }> };
    expect([lock.version, lock.packages['']?.version]).toEqual([pkg.version, pkg.version]);
  });

  it('no workflow, script or package script publishes, tags or releases', () => {
    const texts = [...filesUnder('.github'), ...filesUnder('scripts')].filter((f) => !f.endsWith('.md')).map((f) => [f, readFileSync(f, 'utf8')] as const);
    texts.push(['package.json scripts', Object.values(pkg.scripts).join('\n')]);
    for (const [name, text] of texts) {
      expect(text, name).not.toMatch(/npm\s+publish|pnpm\s+publish|yarn\s+publish|gh\s+release|git\s+tag\b|gh\s+repo\s+edit|--visibility/);
    }
  });

  it('points to the repository', () => {
    expect(JSON.stringify(pkg.repository)).toContain('github.com/arunav25/mysql-undo');
    expect(JSON.stringify(pkg.bugs)).toContain('github.com/arunav25/mysql-undo');
    expect(pkg.homepage).toContain('github.com/arunav25/mysql-undo');
  });
});
