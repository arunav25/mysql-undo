import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { fencedBlocks, headings, sectionByHeading } from '../helpers/docs.js';
import { servers } from '../helpers/servers.js';

const README = readFileSync('README.md', 'utf8');
const PUBLIC_FILES = ['README.md', 'scripts/demo.ts', 'scripts/demo-guard.ts', 'scripts/demo-normalize.ts'];

describe('README structure', () => {
  it('has the sections in order: problem, demo, command, limits, setup, SDK, how it works, safety', () => {
    const lines = README.split('\n');
    expect(lines[0]).toBe('# mysql-undo');
    const firstParagraph = lines.slice(2, lines.indexOf('', 2)).join(' ');
    expect(firstParagraph.endsWith('.')).toBe(true);
    expect(firstParagraph.slice(0, -1)).not.toMatch(/\. [A-Z]/); // one sentence
    const h2 = headings(README, 2);
    const order = ['Demo', 'Try it', "What it can't undo", 'Setup', 'SDK examples', 'How it works', 'Safety'];
    const at = order.map((h) => h2.indexOf(h));
    expect(at.every((i) => i >= 0), h2.join(', ')).toBe(true);
    expect([...at].sort((a, b) => a - b)).toEqual(at);
    // The demo comes before the command, and the first heading is the demo.
    expect(h2[0]).toBe('Demo');
  });

  it('points only to local images that exist', () => {
    const demo = sectionByHeading(README, 'Demo');
    const images = [...demo.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)].map((m) => m[1] as string);
    for (const img of images) expect(existsSync(img), `image ${img}`).toBe(true);
    expect(README).not.toMatch(/!\[[^\]]*\]\(https?:/); // no remote images
  });

  it('has no invented numbers, users or testimonials', () => {
    for (const f of PUBLIC_FILES.filter((x) => x.endsWith('.md'))) {
      if (!existsSync(f)) continue;
      const text = readFileSync(f, 'utf8');
      expect(text, f).not.toMatch(/benchmark|testimonial|users love|trusted by|\d+\s*(?:\+\s*)?(?:users|companies|stars|downloads)/i);
      expect(text, f).not.toContain('img.shields.io/npm');
    }
  });

  it('shows no real credentials', () => {
    const secrets = [...servers.map((s) => new URL(s.uri).password), 'Th0w@way'];
    const docs = readdirSync('docs').filter((f) => f.endsWith('.md')).map((f) => `docs/${f}`);
    for (const f of [...PUBLIC_FILES, ...docs]) {
      if (!existsSync(f)) continue;
      const text = readFileSync(f, 'utf8');
      for (const s of secrets) expect(text, f).not.toContain(s);
      for (const m of text.matchAll(/mysql:\/\/([^\s'"`)>]*)/g)) {
        const rest = m[1] as string;
        const info = rest.includes('@') ? rest.slice(0, rest.indexOf('@')) : '';
        expect(['', 'user', 'user:password', 'root:x'], `${f}: ${m[0]}`).toContain(info);
      }
    }
  });

  it('has a section extractor that stays inside its section', () => {
    const md = '# t\n\n## One\nalpha\n\n## Two\nbeta\n```\n## not a heading\n```\ngamma\n';
    expect(sectionByHeading(md, 'One')).toContain('alpha');
    expect(sectionByHeading(md, 'One')).not.toContain('beta');
    expect(sectionByHeading(md, 'Two')).toContain('gamma');
    expect(fencedBlocks(md)).toHaveLength(1);
    expect(() => sectionByHeading(md, 'Three')).toThrow();
  });
});
