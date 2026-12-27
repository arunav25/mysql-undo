import { describe, expect, it } from 'vitest';
import { isSafeIdent, quoteIdent } from '../../../src/plan/ident.js';
import { exactPredicate, literalFor, looseEquals, ValueError } from '../../../src/plan/literal.js';
import type { ColumnInfo } from '../../../src/types.js';

const col = (dataType: string, name = 'c'): ColumnInfo => ({ name, type: dataType, dataType, charset: null, nullable: true, generated: false, exactness: 'exact' });

describe('literalFor', () => {
  it('writes numbers exactly', () => {
    expect(literalFor(col('int'), -5)).toBe('-5');
    expect(literalFor(col('bigint'), '9223372036854775807')).toBe('9223372036854775807');
    expect(literalFor(col('bigint'), '18446744073709551615')).toBe('18446744073709551615');
    expect(literalFor(col('decimal'), '-0.000000000000000000000000000001')).toBe('-0.000000000000000000000000000001');
    expect(literalFor(col('double'), -0)).toBe('-0e0');
    expect(literalFor(col('double'), 5e-324)).toBe('5e-324');
    expect(literalFor(col('double'), 1e21)).toBe('1e+21');
    expect(literalFor(col('double'), 1.7976931348623157e308)).toBe('1.7976931348623157e+308');
    expect(literalFor(col('float'), 0.1)).toBe('1e-1');
  });

  it('rejects values of the wrong form', () => {
    expect(() => literalFor(col('int'), 1.5)).toThrow(ValueError);
    expect(() => literalFor(col('int'), '1')).toThrow(ValueError);
    expect(() => literalFor(col('bigint'), '1; DROP TABLE x')).toThrow(ValueError);
    expect(() => literalFor(col('bigint'), 5)).toThrow(ValueError);
    expect(() => literalFor(col('decimal'), '1e5')).toThrow(ValueError);
    expect(() => literalFor(col('double'), Number.NaN)).toThrow(ValueError);
    expect(() => literalFor(col('double'), Infinity)).toThrow(ValueError);
    expect(() => literalFor(col('date'), "2020-01-01' OR '1")).toThrow(ValueError);
    expect(() => literalFor(col('datetime'), '2020-01-01')).toThrow(ValueError);
    expect(() => literalFor(col('blob'), 'text')).toThrow(ValueError);
    expect(() => literalFor(col('varchar'), Buffer.from('x'))).toThrow(ValueError);
    expect(() => literalFor(col('varchar'), '\ud800')).toThrow(ValueError);
    expect(() => literalFor(col('json'), '{"a":1}')).toThrow(ValueError); // not the server's text form
    expect(() => literalFor(col('json'), Buffer.from('{}'))).toThrow(ValueError);
    expect(literalFor(col('json'), '{"a": 1}')).toBe(`CAST(_utf8mb4 X'${Buffer.from('{"a": 1}').toString('hex')}' AS JSON)`);
    expect(literalFor(col('json'), null)).toBe('NULL');
  });

  it('keeps hostile text out of the SQL', () => {
    for (const v of ["'", '\\', '`', '"', '\0', '\n', "a'; DROP TABLE t; --", 'é', '😀', ';']) {
      const lit = literalFor(col('varchar'), v);
      expect(lit).toMatch(/^_utf8mb4 X'([0-9a-f]{2})*'$/);
      expect(lit).not.toMatch(/[\\`"';\n]\s*DROP/);
    }
    expect(literalFor(col('varchar'), 'plain text 1')).toBe("'plain text 1'");
    expect(literalFor(col('varchar'), '')).toBe("''");
    expect(literalFor(col('blob'), Buffer.from([0, 0xff, 0x27]))).toBe("X'00ff27'");
    expect(literalFor(col('blob'), Buffer.alloc(0))).toBe("X''");
  });

  it('compares text and binary as bytes, and NULL with IS NULL', () => {
    expect(exactPredicate(col('varchar'), 'a')).toBe("CAST(CONVERT(`c` USING utf8mb4) AS BINARY) <=> X'61'");
    expect(exactPredicate(col('blob'), Buffer.from([1]))).toBe("CAST(`c` AS BINARY) <=> X'01'");
    expect(exactPredicate(col('varchar'), null)).toBe('`c` IS NULL');
    expect(exactPredicate(col('int'), 3)).toBe('`c` <=> 3');
  });
});

const typed = (dataType: string, type: string, charset: string | null = null): ColumnInfo => ({ ...col(dataType), type, charset });

describe('ENUM, SET, YEAR and text bytes', () => {
  const en = typed('enum', "enum('a,b','it''s','')");
  const st = typed('set', "set('a','b','c')");
  it('writes an index, a mask and a year as numbers, never a label', () => {
    expect(literalFor(en, 1)).toBe('1');
    expect(literalFor(en, 3)).toBe('3');
    for (const bad of [0, 4, -1, 1.5, 'a,b', "1; DROP TABLE t"]) expect(() => literalFor(en, bad as never), String(bad)).toThrow(ValueError);
    expect(literalFor(st, '0')).toBe('0');
    expect(literalFor(st, '7')).toBe('7');
    for (const bad of ['8', 7, '-1', '1e2', "7'", '99999999999999999999999']) expect(() => literalFor(st, bad as never), String(bad)).toThrow(ValueError);
    const big = typed('set', `set(${Array.from({ length: 64 }, (_, i) => `'m${i}'`).join(',')})`);
    expect(literalFor(big, '18446744073709551615')).toBe('18446744073709551615');
    expect(() => literalFor(big, '18446744073709551616')).toThrow(ValueError);
    expect(literalFor(typed('year', 'year'), 0)).toBe('0');
    expect(literalFor(typed('year', 'year'), 1901)).toBe('1901');
    for (const bad of [1900, 2156, 1.5, '2000']) expect(() => literalFor(typed('year', 'year'), bad as never)).toThrow(ValueError);
    expect(exactPredicate(st, '7')).toBe('CAST(`c` AS UNSIGNED) <=> CAST(7 AS UNSIGNED)');
  });
  it('writes bytes of a proven charset with its introducer, and takes the charset only from the live column', () => {
    const l1 = typed('varchar', 'varchar(9)', 'latin1');
    expect(literalFor(l1, Buffer.from([0x80, 0x27, 0x5c]))).toBe("_latin1 X'80275c'");
    expect(exactPredicate(l1, Buffer.from([0x80]))).toBe("CAST(`c` AS BINARY) <=> X'80'");
    for (const cs of ["latin1'; DROP TABLE t; --", 'klingon', '', null, 'LATIN1 ', 'latin1 x']) {
      expect(() => literalFor(typed('varchar', 'varchar(9)', cs), Buffer.from('x')), String(cs)).toThrow(ValueError);
    }
  });
  it('compares JSON as the text of the server, as bytes, and keeps it out of keys', () => {
    expect(exactPredicate(col('json'), '[1]')).toBe(`CAST(CAST(\`c\` AS CHAR) AS BINARY) <=> X'${Buffer.from('[1]').toString('hex')}'`);
    expect(exactPredicate(col('json'), null)).toBe('`c` IS NULL');
    expect(() => looseEquals(col('json'), '[1]')).toThrow(ValueError);
  });
});

describe('identifiers', () => {
  it('doubles backticks and rejects control characters', () => {
    expect(quoteIdent('a`b')).toBe('`a``b`');
    expect(quoteIdent("a'b\\")).toBe("`a'b\\`");
    expect(isSafeIdent('ok name')).toBe(true);
    expect(isSafeIdent('a\nb')).toBe(false);
    expect(isSafeIdent('a\0b')).toBe(false);
    expect(isSafeIdent('')).toBe(false);
    expect(isSafeIdent('\ud800')).toBe(false);
  });
});
