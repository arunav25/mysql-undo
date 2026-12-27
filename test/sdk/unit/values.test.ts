import { describe, expect, it } from 'vitest';
import { classifyColumn, classifyValue, enumMemberCount, normalizeValue, type ColumnDef } from '../../../src/values.js';

const def = (dataType: string, columnType = dataType, charset: string | null = null): ColumnDef => ({ name: 'c', dataType, columnType, charset });

describe('exactness', () => {
  it('numbers, decimals, dates and binary are exact', () => {
    for (const t of ['int', 'bigint', 'decimal', 'double', 'datetime', 'timestamp', 'blob', 'bit', 'binary']) {
      expect(classifyColumn(def(t)).exactness).toBe('exact');
    }
  });
  it('text is exact in a proven charset, as bytes; an unknown charset is unproven', () => {
    expect(classifyColumn(def('varchar', 'varchar(9)', 'utf8mb4')).exactness).toBe('exact');
    for (const cs of ['latin1', 'sjis', 'utf16', 'gbk', 'cp1251']) expect(classifyColumn(def('varchar', 'varchar(9)', cs)).exactness).toBe('exact');
    const odd = def('varchar', 'varchar(9)', 'klingon');
    expect(classifyColumn(odd).exactness).toBe('unproven');
    expect(classifyColumn(odd).reason).toMatch(/charset klingon is not proven/);
    expect(classifyValue(odd, Buffer.from('abc'))).toMatch(/not proven/);
    const latin = def('varchar', 'varchar(9)', 'latin1');
    expect(classifyValue(latin, Buffer.from([0x80, 0x5c]))).toBeNull();
    expect(normalizeValue(latin, Buffer.from('abc'))).toEqual(Buffer.from('abc')); // bytes, never decoded
    // utf8: valid bytes are text, invalid bytes are refused
    const u = def('varchar', 'varchar(9)', 'utf8mb4');
    expect(normalizeValue(u, Buffer.from('é😀'))).toBe('é😀');
    expect(classifyValue(u, Buffer.from([0xff, 0x41]))).toMatch(/^invalid-utf8/);
  });
  it('enum is an index and set a mask, whatever the labels are', () => {
    const e = def('enum', "enum('a,b','it''s','')");
    expect(classifyColumn(e).exactness).toBe('exact');
    expect(classifyValue(e, 1)).toBeNull();
    expect(classifyValue(e, 3)).toBeNull();
    expect(classifyValue(e, 0)).toMatch(/^enum-index-0/);
    expect(classifyValue(e, 'a,b')).toBe('enum-not-an-index');
    expect(classifyValue(e, undefined)).not.toBeNull();
    const s = def('set', "set('x','y')");
    expect(classifyValue(s, '0')).toBeNull();
    expect(classifyValue(s, '18446744073709551615')).toBeNull();
    expect(classifyValue(s, 3)).toBe('set-not-a-mask');
    expect(enumMemberCount("enum('a,b','it''s','')")).toBe(3);
    expect(classifyColumn(def('enum', 'enum()')).exactness).toBe('unproven');
  });
  it('YEAR 0000 is 0 and exact; JSON is exact per value', () => {
    expect(classifyValue(def('json'), null)).toBeNull();
    expect(classifyColumn(def('json')).exactness).toBe('unproven');
    expect(classifyValue(def('json'), Buffer.from([0x04, 0x01]))).toBeNull(); // the literal true
    expect(normalizeValue(def('json'), Buffer.from([0x04, 0x01]))).toBe('true');
    expect(classifyValue(def('json'), Buffer.alloc(0))).toBe('json-malformed');
    expect(normalizeValue(def('json'), Buffer.alloc(0))).toEqual(Buffer.alloc(0));
    expect(classifyValue(def('json'), '{"a": 1}')).toBeNull(); // a cell of a plan: canonical text
    expect(classifyValue(def('json'), '{"a":1}')).toBe('json-not-canonical');
    expect(classifyValue(def('year'), 2024)).toBeNull();
    expect(classifyValue(def('year'), 0)).toBeNull();
    expect(normalizeValue(def('year'), 0)).toBe(0);
    expect(classifyValue(def('year'), 1900)).toBe('year-out-of-range');
  });
  it('geometry stays unproven', () => {
    expect(classifyColumn(def('point')).exactness).toBe('unproven');
    expect(classifyValue(def('point'), Buffer.from([1]))).toMatch(/not covered/);
  });
});

describe('normalizeValue', () => {
  it('keeps BIGINT as a decimal string', () => {
    expect(normalizeValue(def('bigint'), '18446744073709551615')).toBe('18446744073709551615');
    expect(normalizeValue(def('bigint'), 5)).toBe('5');
    expect(normalizeValue(def('bigint'), -9223372036854775808n)).toBe('-9223372036854775808');
  });
  it('keeps Buffers, numbers and null', () => {
    expect(normalizeValue(def('blob'), Buffer.from([1, 2]))).toEqual(Buffer.from([1, 2]));
    expect(normalizeValue(def('double'), -0)).toBe(-0);
    expect(normalizeValue(def('int'), null)).toBeNull();
  });
});
