import { describe, expect, it } from 'vitest';
import { canonicalJsonText, JSON_MAX_DEPTH, quoteJsonString, renderDouble, renderJsonb } from '../../../src/json/jsonb.js';

const small = (obj: Buffer) => Buffer.concat([Buffer.from([0x00]), obj]);

describe('renderDouble', () => {
  it('prints plain shortest digits, with .0 for whole numbers, inside the proven band', () => {
    const cases: Array<[number, string]> = [
      [0.1, '0.1'], [100, '100.0'], [-2.5, '-2.5'], [123.456, '123.456'], [1e-5, '0.00001'], [1.5e-5, '0.000015'],
      [99999999999999, '99999999999999.0'], [0, '0.0'], [-0, '-0.0'], [1e14, '100000000000000.0'], [0.30000000000001, '0.30000000000001'],
    ];
    for (const [x, text] of cases) expect(renderDouble(x), String(x)).toBe(text);
  });
  it('refuses what is outside the band or has more than 15 digits', () => {
    for (const x of [1e15, 1e-6, 5e-324, 1e308, 0.1 + 0.2, Math.PI, Number.NaN, Infinity, -Infinity, 123456789012345.6]) {
      expect(renderDouble(x), String(x)).toBeNull();
    }
  });
});

describe('quoteJsonString', () => {
  it('escapes like the server', () => {
    expect(quoteJsonString('a"b\\c\n\t\u0001\u001f\u007f/é😀 ')).toBe('"a\\"b\\\\c\\n\\t\\u0001\\u001f\u007f/é😀 "');
  });
});

describe('renderJsonb', () => {
  it('reads scalars', () => {
    expect(renderJsonb(Buffer.from([0x04, 0x00]))).toEqual({ ok: true, text: 'null' });
    expect(renderJsonb(Buffer.from([0x04, 0x02]))).toEqual({ ok: true, text: 'false' });
    expect(renderJsonb(Buffer.from([0x05, 0xff, 0xff]))).toEqual({ ok: true, text: '-1' });
    expect(renderJsonb(Buffer.from([0x0c, 0x03, 0x61, 0x22, 0x62]))).toEqual({ ok: true, text: '"a\\"b"' });
    const d = Buffer.alloc(9);
    d[0] = 0x0b;
    d.writeDoubleLE(0.5, 1);
    expect(renderJsonb(d)).toEqual({ ok: true, text: '0.5' });
  });
  it('reads a small object and array', () => {
    // {"a": 1}: count 1, size 12, key entry (offset 12? computed), value entry int16 1
    const keyOffset = 4 + 4 + 3; // header (count, size) + key entry (4) + value entry (3)
    const body = Buffer.concat([
      Buffer.from([1, 0, keyOffset + 1, 0]), // count, size (placeholder fixed below)
      Buffer.from([keyOffset, 0, 1, 0]), // key entry: offset, length 1
      Buffer.from([0x05, 1, 0]), // value entry: int16 inline 1
      Buffer.from('a'),
    ]);
    body.writeUInt16LE(body.length, 2);
    expect(renderJsonb(small(body))).toEqual({ ok: true, text: '{"a": 1}' });
    const arr = Buffer.concat([Buffer.from([2, 0, 0, 0]), Buffer.from([0x05, 1, 0, 0x04, 1, 0])]);
    arr.writeUInt16LE(arr.length, 2);
    expect(renderJsonb(Buffer.concat([Buffer.from([0x02]), arr]))).toEqual({ ok: true, text: '[1, true]' });
  });
  it('refuses opaque values, decimals, bad integer kinds and unsorted keys', () => {
    expect(renderJsonb(Buffer.from([0x0f, 0x0b, 0x02, 0x01, 0x02]))).toEqual({ ok: false, reason: 'json-opaque-value' });
    expect(renderJsonb(Buffer.from([0x0f, 0xf6, 0x02, 0x01, 0x02]))).toEqual({ ok: false, reason: 'json-decimal' });
    expect(renderJsonb(Buffer.from([0x06, 5, 0]))).toEqual({ ok: false, reason: 'json-integer-kind' });
    const keys = Buffer.concat([
      Buffer.from([2, 0, 0, 0]),
      Buffer.from([18, 0, 1, 0, 19, 0, 1, 0]), // keys "b" then "a": not sorted
      Buffer.from([0x05, 1, 0, 0x05, 2, 0]),
      Buffer.from('ba'),
    ]);
    keys.writeUInt16LE(keys.length, 2);
    expect(renderJsonb(small(keys))).toEqual({ ok: false, reason: 'json-key-order-unproven' });
  });
  it('refuses malformed input instead of crashing', () => {
    expect(renderJsonb(Buffer.alloc(0))).toEqual({ ok: false, reason: 'json-malformed' });
    expect(renderJsonb(Buffer.from([0x0c, 0x05, 0x61]))).toEqual({ ok: false, reason: 'json-malformed' });
    expect(renderJsonb(Buffer.from([0x0c, 0x01, 0xff]))).toEqual({ ok: false, reason: 'json-malformed' });
    expect(renderJsonb(Buffer.from([0x0c, 0xff, 0xff, 0xff, 0xff, 0xff, 0x01]))).toEqual({ ok: false, reason: 'json-malformed' });
    expect(renderJsonb(Buffer.from([0x77, 0, 0]))).toEqual({ ok: false, reason: 'json-malformed' });
    expect(renderJsonb(Buffer.from([0x02, 5, 0, 4, 0, 0, 0]))).toEqual({ ok: false, reason: 'json-malformed' });
    // An array that claims a huge count must not allocate or loop.
    expect(renderJsonb(Buffer.from([0x03, 0xff, 0xff, 0xff, 0xff, 8, 0, 0, 0]))).toEqual({ ok: false, reason: 'json-malformed' });
    // Offsets that point back into the header or outside.
    expect(renderJsonb(Buffer.from([0x02, 1, 0, 9, 0, 0x0c, 1, 0, 0x61]))).toEqual({ ok: false, reason: 'json-malformed' });
  });
  it('limits the depth without using the call stack', () => {
    // Build [[[...]]] of depth n: each level is a small array of one array element.
    const nest = (n: number): Buffer => {
      let inner = Buffer.from([0x02, 0, 0, 4, 0]); // empty array: type, count 0, size 4
      for (let i = 1; i < n; i++) {
        const body = Buffer.concat([Buffer.from([1, 0, 0, 0, 0x02, 7, 0]), inner.subarray(1)]);
        body.writeUInt16LE(body.length, 2);
        inner = Buffer.concat([Buffer.from([0x02]), body]);
      }
      return inner;
    };
    const ok = renderJsonb(nest(JSON_MAX_DEPTH));
    expect(ok.ok).toBe(true);
    expect(renderJsonb(nest(JSON_MAX_DEPTH + 1))).toEqual({ ok: false, reason: 'json-too-deep' });
    expect(renderJsonb(nest(5000))).toEqual({ ok: false, reason: 'json-too-deep' });
  });
});

describe('canonicalJsonText', () => {
  it('accepts exactly the text the server prints', () => {
    for (const t of ['null', 'true', '[]', '{}', '[1, 2.5, "x"]', '{"b": 1, "aa": [1.0, -0.0], "é": "😀"}', '"a\\nb"', '18446744073709551615', '-9223372036854775808']) {
      expect(canonicalJsonText(t), t).toBe(t);
    }
  });
  it('rejects every other form', () => {
    for (const t of ['{"a":1}', '[1,2]', ' [1]', '[1] ', '{"a": 1, "a": 2}', '{"b": 1, "a": 2}', '1e3', '1.50', '0.1000000000000000055511151231257827', '[1,', '', 'NaN',
      '"\\ud800"', '"\\u00e9"', '18446744073709551616', '-9223372036854775809', '{"a": 01}', "'a'", '[1e400]', '"a\u0001"']) {
      expect(canonicalJsonText(t), t).toBeNull();
    }
    expect(canonicalJsonText(`${'['.repeat(101)}${']'.repeat(101)}`)).toBeNull();
    expect(canonicalJsonText(`${'['.repeat(100)}${']'.repeat(100)}`)).not.toBeNull();
  });
});
