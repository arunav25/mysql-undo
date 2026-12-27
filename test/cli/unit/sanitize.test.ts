import { describe, expect, it } from 'vitest';
import { jsonText, safeStream, sanitize } from '../../../src/cli/sanitize.js';

describe('sanitize', () => {
  it('escapes C0, DEL, C1, bidi, separators and lone surrogates; keeps ordinary text', () => {
    expect(sanitize('plain é 😀 text')).toBe('plain é 😀 text');
    expect(sanitize('a\u001b[31mb')).toBe('a\\e[31mb');
    expect(sanitize('x\r\n\t\b')).toBe('x\\r\\n\\t\\b');
    expect(sanitize('\u0085\u007f\u0000')).toBe('\\x85\\x7f\\x00');
    expect(sanitize('\u202e\u2066\u2028')).toBe('\\u{202e}\\u{2066}\\u{2028}');
    expect(sanitize('a\ud800b')).toBe('a\\u{d800}b');
    expect(sanitize('ok 😀')).toBe('ok 😀');
  });

  it('safeStream keeps the line break the renderer wrote and nothing else', () => {
    expect(safeStream('a\nb\u001bc\r')).toBe('a\nb\\ec\\r');
  });
});

describe('jsonText', () => {
  it('writes -0, escapes what JSON.stringify leaves raw, and stays valid JSON', () => {
    const t = jsonText({ a: -0, b: 0, c: '\u007f\u202e\u0085\u2028', d: [1, 'x'], e: 'quote"\\' });
    expect(t).toBe('{"a":-0,"b":0,"c":"\\u007f\\u202e\\u0085\\u2028","d":[1,"x"],"e":"quote\\"\\\\"}');
    expect(() => JSON.parse(t.replace('-0', '0'))).not.toThrow();
    expect(JSON.parse(t.replace('"a":-0', '"a":0')).c).toBe('\u007f\u202e\u0085\u2028');
  });

  it('keeps structural newlines of pretty output', () => {
    expect(jsonText({ a: 1 }, 2)).toBe('{\n  "a": 1\n}');
  });
});
