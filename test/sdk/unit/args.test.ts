import { describe, expect, it } from 'vitest';
import { checkMemoryOption, parseSince, parseTable, parseUri } from '../../../src/args.js';
import { ArgumentError } from '../../../src/errors.js';

describe('parseSince', () => {
  const now = Date.UTC(2026, 0, 1);
  it('accepts durations', () => {
    expect(parseSince('30s', now).cutoffMs).toBe(now - 30_000);
    expect(parseSince('10m', now).cutoffMs).toBe(now - 600_000);
    expect(parseSince('2h', now).cutoffMs).toBe(now - 7_200_000);
    expect(parseSince('1d', now).cutoffMs).toBe(now - 86_400_000);
  });
  it('accepts a past Date', () => {
    expect(parseSince(new Date(now - 5000), now).cutoffMs).toBe(now - 5000);
  });
  it.each(['0m', '1w', '-5m', 'm', '10', '1234567890s', ''])('rejects %j', (v) => {
    expect(() => parseSince(v, now)).toThrow(ArgumentError);
  });
  it('rejects a future or invalid Date', () => {
    expect(() => parseSince(new Date(now + 1), now)).toThrow(ArgumentError);
    expect(() => parseSince(new Date('nope'), now)).toThrow(ArgumentError);
  });
});

describe('parseTable', () => {
  it('splits name and schema.name', () => {
    expect(parseTable('t')).toEqual({ schema: undefined, table: 't' });
    expect(parseTable('s.t')).toEqual({ schema: 's', table: 't' });
  });
  it('keeps odd characters as data', () => {
    expect(parseTable('a`b;c"d').table).toBe('a`b;c"d');
  });
  it.each(['', 'a.b.c', '.t', 's.', 'x'.repeat(65), 'a\0b'])('rejects %j', (v) => {
    expect(() => parseTable(v)).toThrow(ArgumentError);
  });
});

describe('options', () => {
  it('checks the memory limit', () => {
    expect(checkMemoryOption(undefined)).toBe(268_435_456);
    expect(checkMemoryOption(1_048_576)).toBe(1_048_576);
    expect(() => checkMemoryOption(1000)).toThrow(ArgumentError);
    expect(() => checkMemoryOption(1.5e6 + 0.5)).toThrow(ArgumentError);
  });
  it('parses the uri without echoing it on error', () => {
    expect(parseUri('mysql://u:p%40ss@h:3307/db')).toMatchObject({ user: 'u', password: 'p@ss', host: 'h', port: 3307, database: 'db' });
    for (const bad of ['http://u:secret@h/db', 'not a url secret']) {
      try {
        parseUri(bad);
        expect.unreachable();
      } catch (e) {
        expect(e).toBeInstanceOf(ArgumentError);
        expect(String((e as Error).message)).not.toContain('secret');
      }
    }
  });
});
