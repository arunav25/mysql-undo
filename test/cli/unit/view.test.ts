import { describe, expect, it } from 'vitest';
import { CELL_WIDTH, viewCell } from '../../../src/cli/view.js';
import { enumLabel, enumMembers, setLabels } from '../../../src/values.js';

const col = (type: string) => ({ type, dataType: type.split('(')[0] as string });
const members = (n: number) => Array.from({ length: n }, (_, i) => `'m${i}'`).join(',');

describe('ENUM and SET members', () => {
  it('parses quotes, commas, parentheses, backslashes and empty labels', () => {
    expect(enumMembers("enum('a,b','it''s','(x)','back\\\\slash','')")).toEqual(['a,b', "it's", '(x)', 'back\\slash', '']);
    expect(enumLabel("enum('new','active')", 2)).toBe('active');
    expect(setLabels("set('a','b','c,d')", '5')).toEqual(['a', 'c,d']);
  });

  it('a 64-member SET, the empty set, index 0 and a type that does not parse give no guess', () => {
    const big = `set(${members(64)})`;
    expect(setLabels(big, '9223372036854775808')).toEqual(['m63']);
    expect(setLabels(big, '18446744073709551615')?.length).toBe(64);
    expect(setLabels("set('a','b')", '0')).toEqual([]);
    expect(setLabels("set('a','b')", '4')).toBeUndefined();
    expect(enumLabel("enum('a')", 0)).toBeUndefined();
    expect(enumLabel("enum('a')", 2)).toBeUndefined();
    expect(enumMembers("enum('a','b")).toBeNull();
    expect(enumMembers("enum('a' 'b')")).toBeNull();
    expect(enumMembers("enum('a','b',)")).toBeNull();
    expect(enumMembers("enum('a\\n')")).toBeNull();
    expect(enumMembers('varchar(10)')).toBeNull();
    expect(setLabels("set('a','b')", 'x')).toBeUndefined();
  });
});

describe('viewCell', () => {
  it('shows ENUM and SET labels with the stored value, in text and JSON', () => {
    expect(viewCell(2, col("enum('new','active')"))).toMatchObject({ text: "'active' (2)", json: { value: 2, label: 'active' } });
    expect(viewCell('3', col("set('a','b')"))).toMatchObject({ text: "'a,b' (3)", json: { value: '3', labels: ['a', 'b'] } });
    expect(viewCell('0', col("set('a','b')"))).toMatchObject({ text: "'' (0)", json: { value: '0', labels: [] } });
    expect(viewCell(0, col("enum('a')"))).toMatchObject({ text: '0 (invalid value)', json: 0 });
    // No member for the index, or a type that does not parse: the stored value alone.
    expect(viewCell(5, col("enum('a')"))).toMatchObject({ text: '5', json: 5 });
    expect(viewCell(1, col('enum(broken'))).toMatchObject({ text: '1', json: 1 });
  });

  it('labels are escaped and cut like other text', () => {
    const v = viewCell(1, col("enum('\u001b[31m')"));
    expect(v.text).toBe("'\\e[31m' (1)");
    const long = viewCell(1, col(`enum('${'x'.repeat(100)}')`));
    expect(long.truncated).toBe(true);
    expect((long.json as { label: string }).label.length).toBe(CELL_WIDTH);
  });

  it('numbers, strings and buffers keep their exact digits and are cut with a mark', () => {
    expect(viewCell('9007199254740993', col('bigint'))).toMatchObject({ text: "'9007199254740993'", json: '9007199254740993' });
    expect(viewCell(-0, col('int'))).toMatchObject({ text: '-0' });
    expect(viewCell(null, undefined)).toEqual({ text: 'NULL', json: null, truncated: false });
    const b = viewCell(Buffer.alloc(100, 0xab), col('blob'));
    expect(b.truncated).toBe(true);
    expect(b.json).toEqual({ hex: 'ab'.repeat(20), bytes: 100 });
    expect(b.text).toBe(`0x${'ab'.repeat(20)}... (100 bytes)`);
    const s = viewCell('é'.repeat(100), col('varchar(200)'));
    expect(s).toMatchObject({ truncated: true });
    expect(s.text.endsWith("'...")).toBe(true);
  });
});
