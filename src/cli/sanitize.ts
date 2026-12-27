import { randomBytes } from 'node:crypto';

/**
 * Characters that must never reach a terminal as they are: C0 and C1 controls, DEL, line and paragraph separators,
 * bidi controls and marks, and the byte order mark. A surrogate that is not half of a pair is matched too.
 */
const CLASS = String.raw`\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff`;
const LONE = String.raw`[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]`;
const UNSAFE = new RegExp(`[${CLASS}]|${LONE}`, 'g');
const UNSAFE_KEEP_NEWLINE = new RegExp(`[${CLASS.replace(String.raw`\u0000-\u001f`, String.raw`\u0000-\u0009\u000b-\u001f`)}]|${LONE}`, 'g');

const NAMED: Record<number, string> = { 9: '\\t', 10: '\\n', 13: '\\r', 8: '\\b', 27: '\\e' };

function escapeChar(ch: string): string {
  const n = ch.charCodeAt(0);
  const named = NAMED[n];
  if (named) return named;
  return n <= 0xff ? `\\x${n.toString(16).padStart(2, '0')}` : `\\u{${n.toString(16)}}`;
}

/** Text mode: escapes every character of the set, newline included. For database text inside a line. */
export const sanitize = (s: string): string => s.replace(UNSAFE, escapeChar);

/** The last filter on everything printed: like sanitize, but a newline stays, because the renderer wrote it. */
export const safeStream = (s: string): string => s.replace(UNSAFE_KEEP_NEWLINE, escapeChar);

const NEG_ZERO = `\u0000negzero:${randomBytes(12).toString('hex')}`;
/**
 * JSON text of a value: JSON.stringify, then the same set escaped as \uXXXX (JSON.stringify leaves DEL, C1,
 * bidi controls and U+2028/9 as they are). A `-0` is written as `-0`.
 */
export function jsonText(v: unknown, space?: number): string {
  const text = JSON.stringify(v, (_k, x: unknown) => (x === 0 && Object.is(x, -0) ? NEG_ZERO : x), space);
  return text
    .replaceAll(JSON.stringify(NEG_ZERO), '-0')
    .replace(UNSAFE_KEEP_NEWLINE, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}
