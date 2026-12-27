// No database: negative controls for the comparer and the classifier, redaction, and repository rules.
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { classify, type ServerValue } from '../../spike/precision/canon.js';
import { diffSnapshots, type TableSnapshot } from '../../spike/restore/snapshot.js';
import { redact, secretsOf } from '../../spike/safety/redact.js';

const snap = (rows: string[][], checksum = '1'): TableSnapshot => ({ columns: ['id', 'v'], rows, checksum });
const sv = (text: string, hex = '', isNull = false): ServerValue => ({ isNull, text, hex });

describe('diffSnapshots cannot hide a difference', () => {
  const base = snap([['1|31', '9223372036854775807|39323233']]);
  it.each<[string, TableSnapshot, TableSnapshot]>([
    ['BIGINT differing in the last digit', snap([['1|31', '9223372036854775806|39323233']]), base],
    ['DECIMAL 1.10 vs 1.1', snap([['1|31', '1.1|312E31']]), snap([['1|31', '1.10|312E3130']])],
    ['BINARY with a trailing zero byte', snap([['1|31', '|AB']]), snap([['1|31', '|AB00']])],
    ['zero date vs NULL', snap([['1|31', 'NULL']]), snap([['1|31', '0000-00-00|303030302D30302D3030']])],
    ['an extra row', snap([['1|31', 'a'], ['2|32', 'b']]), snap([['1|31', 'a']])],
    ['a swapped row order', snap([['2|32', 'b'], ['1|31', 'a']]), snap([['1|31', 'a'], ['2|32', 'b']])],
    ['only the checksum', snap([['1|31', 'a']], '2'), snap([['1|31', 'a']], '1')],
  ])('%s', (_name, a, b) => {
    expect(diffSnapshots(a, b).length).toBeGreaterThan(0);
  });
  it('reports nothing for identical snapshots', () => {
    expect(diffSnapshots(base, structuredClone(base))).toEqual([]);
  });
});

describe('classify calls lossy values lossy', () => {
  it('a Number carrying a BIGINT above 2^53', () => {
    expect(classify('int', Number('9223372036854775807'), sv('9223372036854775807')).verdict).toBe('lossy');
  });
  it('an exact string for BIGINT', () => {
    expect(classify('int', '9223372036854775807', sv('9223372036854775807')).verdict).toBe('exact');
  });
  it('a Date for DATETIME(6)', () => {
    expect(classify('datetime', new Date('2024-02-29T12:34:56.123Z'), sv('2024-02-29 12:34:56.123457')).verdict).toBe('lossy');
  });
  it('an Invalid Date for a zero date', () => {
    expect(classify('datetime', new Date(NaN), sv('0000-00-00 00:00:00.000000')).verdict).toBe('lossy');
  });
  it('a number for DECIMAL(65,30)', () => {
    expect(classify('decimal', Number('12345678901234567890123456789012345.12'), sv('12345678901234567890123456789012345.123456789012345678901234567890')).verdict).toBe('lossy');
  });
  it('undefined for ENUM index 0', () => {
    expect(classify('enum', undefined, sv('')).verdict).toBe('lossy');
  });
  it('null for a JSON null that is not SQL NULL', () => {
    expect(classify('json', null, sv('null')).verdict).toBe('lossy');
  });
  it('year 1900 for YEAR 0000', () => {
    expect(classify('year', 1900, sv('0000')).verdict).toBe('lossy');
  });
  it('a binary mismatch, and a binary match', () => {
    expect(classify('binary', Buffer.from('ab', 'hex'), sv('', 'AB00')).verdict).toBe('lossy');
    expect(classify('binary', Buffer.from('ab00', 'hex'), sv('', 'AB00')).verdict).toBe('exact');
  });
  it('NULL against NULL is exact, and undefined is not accepted for NULL', () => {
    expect(classify('int', null, sv('', '', true)).verdict).toBe('exact');
    expect(classify('int', undefined, sv('', '', true)).verdict).toBe('lossy');
  });
});

describe('redact', () => {
  const uri = 'mysql://root:p%40ss%3Aw0rd!@db.example:3306';
  it('removes the password, its URL-encoded form and the URI', () => {
    const secrets = secretsOf(uri);
    const text = `connect failed for ${uri}: password p@ss:w0rd! (encoded p%40ss%3Aw0rd!) at mysql://root:other@host/db`;
    const out = redact(text, secrets);
    expect(out).not.toContain('p@ss:w0rd!');
    expect(out).not.toContain('p%40ss%3Aw0rd!');
    expect(out).not.toMatch(/mysql:\/\//);
  });
});

describe('repository rules for the spike', () => {
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = join(dir, name);
      if (name === 'output') continue;
      if (statSync(p).isDirectory()) walk(p);
      else if (p.endsWith('.ts')) files.push(p);
    }
  };
  walk('spike');
  walk('test/spike');

  it('never changes global settings, resets or purges the binlog, or shuts a server down', () => {
    // Built from pieces so that this file does not match itself.
    const forbidden = new RegExp([`SET\\s+${'GLOBAL'}`, `RESET\\s+(${'MASTER'}|${'BINARY'})`, `PURGE\\s+${'BINARY'}`, `${'SHUT'}DOWN`, `FLUSH\\s+${'PRIVILEGES'}`].join('|'), 'i');
    for (const f of files) {
      expect(readFileSync(f, 'utf8').split('\n').filter((l) => forbidden.test(l) && !/binlog_row_metadata|SET GLOBAL and should/.test(l)), f).toEqual([]);
    }
  });

  it('takes server addresses only from test/helpers/servers.ts', () => {
    for (const f of files) {
      expect(readFileSync(f, 'utf8'), f).not.toMatch(/mysql:\/\/[a-z]+:[^@'"\s]+@(127\.0\.0\.1|localhost|mysql-undo)/);
    }
  });

  it('is not part of the package', () => {
    const pkg = JSON.parse(readFileSync('package.json', 'utf8')) as { files: string[]; dependencies: Record<string, string>; devDependencies: Record<string, string>; private: boolean };
    const build = JSON.parse(readFileSync('tsconfig.build.json', 'utf8')) as { include: string[] };
    expect(pkg.files).toEqual(['dist', 'vendor/zongji']);
    expect(build.include).toEqual(['src']);
    expect(pkg.private).toBe(true);
    // The package ships a vendored copy; the registry release is a pinned devDependency for the spike.
    expect(pkg.dependencies['@vlasky/zongji']).toBeUndefined();
    expect(pkg.devDependencies['@vlasky/zongji']).toBe('0.9.0');
  });
});
