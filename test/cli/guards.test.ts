import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
const files = walk('src/cli').filter((f) => f.endsWith('.ts'));

/** Modules the CLI may import from the rest of the package. Everything else is database logic or SDK internals. */
const ALLOWED_INTERNAL = new Set(['../index.js', '../../index.js', '../args.js', '../redact.js', '../errors.js', '../types.js']);

describe('no database logic in the CLI', () => {
  it('imports no database driver, no reader, and only the public SDK surface', () => {
    for (const f of files) {
      const text = readFileSync(f, 'utf8');
      for (const m of text.matchAll(/(?:from|import\()\s*'([^']+)'/g)) {
        const spec = m[1] as string;
        if (spec.startsWith('node:')) continue;
        if (spec.startsWith('.')) {
          const inCli = join(f, '..', spec).replaceAll('\\', '/').startsWith('src/cli/');
          expect(inCli || ALLOWED_INTERNAL.has(spec), `${f} imports ${spec}`).toBe(true);
          continue;
        }
        expect(spec, `${f} imports a package`).not.toMatch(/mysql|zongji|vendor/);
        throw new Error(`${f} imports the package ${spec}`);
      }
    }
  });

  it('holds no SQL in its string literals (help.ts is exempt: it names the GRANT it explains)', () => {
    // A statement shape, upper-case as it is written in SQL: SELECT .. FROM, INSERT INTO, UPDATE x SET, DELETE FROM, SHOW .., GRANT .. ON, START TRANSACTION.
    const sql = /\b(SELECT\s+[^'"`]*\bFROM|INSERT\s+INTO|UPDATE\s+\S+\s+SET|DELETE\s+FROM|SHOW\s+(BINARY|BINLOG|STATUS|VARIABLES|REPLICAS|MASTER)|GRANT\s+\S+.*\bON\b|START\s+TRANSACTION|CREATE\s+(TABLE|USER)|ALTER\s+TABLE|DROP\s+(TABLE|USER|DATABASE))/;
    for (const f of files.filter((x) => !x.endsWith('help.ts'))) {
      for (const [i, line] of readFileSync(f, 'utf8').split('\n').entries()) {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) continue;
        expect(sql.test(line), `${f}:${i + 1}: ${line.trim()}`).toBe(false);
      }
    }
  });

  it('writes files only through the SDK: no write calls of node:fs', () => {
    for (const f of files) {
      expect(readFileSync(f, 'utf8'), f).not.toMatch(/\b(writeFile|appendFile|createWriteStream|unlink|rename|mkdir|copyFile|rm)(Sync)?\s*\(/);
    }
  });
});
