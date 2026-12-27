import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { sectionByHeading, unionMembers } from '../helpers/docs.js';

const README = readFileSync('README.md', 'utf8');
const section = `${sectionByHeading(README, "What it can't undo")}\n${sectionByHeading(README, 'Safety')}`;
// The complete list of codes is in docs/SDK.md, and the README links to it.
const documented = sectionByHeading(readFileSync('docs/SDK.md', 'utf8'), 'Codes');
const has = (text: string, code: string) => new RegExp(`(?<![\\w-])${code.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![\\w-])`).test(text);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? sourceFiles(join(dir, e.name)) : e.name.endsWith('.ts') ? [join(dir, e.name)] : []));
}

/** Error codes of the command line: `code: 'NAME'` in src/cli and the set of quiet codes in main.ts. */
function cliCodes(): string[] {
  const codes = new Set<string>();
  for (const f of sourceFiles('src/cli')) {
    const text = readFileSync(f, 'utf8');
    for (const m of text.matchAll(/code: '([A-Z][A-Z_]+)'/g)) codes.add(m[1] as string);
    for (const m of text.matchAll(/new Set\(\[([^\]]*)\]\)/g)) for (const c of (m[1] as string).matchAll(/'([A-Z][A-Z_]+)'/g)) codes.add(c[1] as string);
  }
  return [...codes];
}

describe('every code in the source is in the list of codes in docs/SDK.md', () => {
  const groups: Array<[string, string[], number]> = [
    ['UndoErrorCode', unionMembers('src/errors.ts', 'UndoErrorCode'), 22],
    ['ApplyReasonCode', unionMembers('src/apply/types.ts', 'ApplyReasonCode'), 22],
    ['RefusalCode', unionMembers('src/plan/types.ts', 'RefusalCode'), 10],
    ['PlanWarning code', unionMembers('src/plan/types.ts', 'PlanWarning', 'code'), 6],
    ['JsonRefusal', unionMembers('src/json/jsonb.ts', 'JsonRefusal'), 8],
    ['CLI codes', cliCodes(), 7],
  ];
  for (const [name, codes, min] of groups) {
    it(name, () => {
      expect(codes.length, `${name} was parsed`).toBeGreaterThanOrEqual(min);
      expect(codes.filter((c) => !has(documented, c))).toEqual([]);
    });
  }

  it('the README links to the list of codes', () => {
    expect(section).toContain('(docs/SDK.md#codes)');
  });

  it('names the per-type refusals that live in reason text', () => {
    const text = readFileSync('src/values.ts', 'utf8');
    const reasons = [...text.matchAll(/'((?:enum-index-0|invalid-utf8)):/g)].map((m) => m[1] as string);
    expect([...new Set(reasons)].sort()).toEqual(['enum-index-0', 'invalid-utf8']);
    for (const r of reasons) expect(has(section, r), r).toBe(true);
  });

  it('names each setting and limit that the code enforces', () => {
    for (const term of ['binlog_format=ROW', 'binlog_row_image=FULL', '5,000', '50 tables', '--max-tables', 'TRUNCATE', 'MariaDB', 'original SQL', 'logged', 'load balancer']) {
      expect(README, term).toContain(term);
    }
  });

  it('checks codes as whole tokens, inside the two sections only', () => {
    expect(has('a `schema-changed` b', 'schema-changed')).toBe(true);
    expect(has('a schema-changed-later b', 'schema-changed')).toBe(false);
    expect(has(section, 'zz-fake-code')).toBe(false);
    const setupOnly = sectionByHeading(README, 'Setup');
    expect(has(section, 'caching_sha2_password')).toBe(false); // a word that only Setup uses is not found in the two sections
    expect(has(setupOnly, 'caching_sha2_password')).toBe(true);
  });
});
