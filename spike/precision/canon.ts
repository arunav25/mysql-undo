// Canonical forms and the exact/lossy decision. "Exact" means the reader's value, rendered in the
// canonical form of its kind, equals what the server returns for the same stored value.
// A value that went through Number or Date is lossy unless its rendering equals the server value.
import type { ReaderValue } from '../reader/types.js';

export type Verdict = 'exact' | 'lossy' | 'unreadable' | 'not-tested';
export type Kind =
  | 'int'
  | 'decimal'
  | 'float'
  | 'binary'
  | 'bit'
  | 'text'
  | 'enum'
  | 'set'
  | 'json'
  | 'datetime'
  | 'timestamp'
  | 'date'
  | 'time'
  | 'year';

/** What the server returned for the stored value. Everything is text or hex, never a JS number. */
export interface ServerValue {
  isNull: boolean;
  text: string; // canonical text by kind (see cases.ts)
  hex: string; // canonical hex by kind ('' when not used)
}

export interface Classification {
  verdict: Verdict;
  readerText: string;
  jsType: string;
  note?: string;
}

const pad = (n: number, w: number) => String(n).padStart(w, '0');

/** Shows a reader value without losing its type. Used as evidence. */
export function describeReaderValue(v: ReaderValue): { text: string; jsType: string } {
  if (v === null) return { text: 'null', jsType: 'null' };
  if (v === undefined) return { text: 'undefined', jsType: 'undefined' };
  if (Buffer.isBuffer(v)) return { text: `Buffer<${v.toString('hex')}>`, jsType: 'Buffer' };
  if (v instanceof Date) return { text: Number.isNaN(v.getTime()) ? 'Invalid Date' : `Date<${v.toISOString()}>`, jsType: 'Date' };
  if (typeof v === 'bigint') return { text: `${v}n`, jsType: 'bigint' };
  if (typeof v === 'number') return { text: Object.is(v, -0) ? '-0' : String(v), jsType: 'number' };
  if (typeof v === 'string') return { text: JSON.stringify(v), jsType: 'string' };
  return { text: JSON.stringify(v, (_k, x: unknown) => (typeof x === 'bigint' ? `${x}n` : x)), jsType: 'object' };
}

/** MySQL's text form of a parsed JSON value (", " and ": " separators). Keys keep their given order. */
export function mysqlJsonText(v: unknown): string {
  if (v === null) return 'null';
  if (typeof v === 'string') return JSON.stringify(v);
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (typeof v === 'bigint') return String(v);
  if (Array.isArray(v)) return `[${v.map(mysqlJsonText).join(', ')}]`;
  if (typeof v === 'object') {
    return `{${Object.entries(v as Record<string, unknown>)
      .map(([k, x]) => `${JSON.stringify(k)}: ${mysqlJsonText(x)}`)
      .join(', ')}}`;
  }
  return String(v);
}

/** Renders a Date as the server would print it, using the zone the reader chose. */
function dateText(d: Date, kind: Kind, utc: boolean): string {
  const g = utc
    ? { y: d.getUTCFullYear(), mo: d.getUTCMonth() + 1, d: d.getUTCDate(), h: d.getUTCHours(), mi: d.getUTCMinutes(), s: d.getUTCSeconds(), ms: d.getUTCMilliseconds() }
    : { y: d.getFullYear(), mo: d.getMonth() + 1, d: d.getDate(), h: d.getHours(), mi: d.getMinutes(), s: d.getSeconds(), ms: d.getMilliseconds() };
  const date = `${pad(g.y, 4)}-${pad(g.mo, 2)}-${pad(g.d, 2)}`;
  if (kind === 'date') return date;
  return `${date} ${pad(g.h, 2)}:${pad(g.mi, 2)}:${pad(g.s, 2)}.${pad(g.ms, 3)}`;
}

export function classify(kind: Kind, reader: ReaderValue, server: ServerValue): Classification {
  const { text: readerText, jsType } = describeReaderValue(reader);
  const out = (verdict: Verdict, note?: string): Classification => (note === undefined ? { verdict, readerText, jsType } : { verdict, readerText, jsType, note });

  if (server.isNull) return reader === null ? out('exact') : out('lossy', 'server value is NULL');
  if (reader === null) return out('lossy', 'reader returned null for a non-NULL value');
  if (reader === undefined) return out('lossy', 'reader returned undefined');

  switch (kind) {
    case 'int': {
      if (typeof reader === 'number') {
        if (!Number.isSafeInteger(reader)) return out('lossy', 'JS number above 2^53');
        return String(reader) === server.text ? out('exact') : out('lossy', 'value differs');
      }
      if (typeof reader === 'string' || typeof reader === 'bigint') {
        try {
          return BigInt(String(reader)).toString() === server.text ? out('exact') : out('lossy', 'value differs');
        } catch {
          return out('lossy', 'not an integer text');
        }
      }
      return out('lossy', 'unexpected type');
    }
    case 'decimal': {
      if (typeof reader === 'string') return reader === server.text ? out('exact') : out('lossy', 'text differs');
      if (typeof reader === 'number') return out('lossy', 'JS number cannot hold this DECIMAL');
      return out('lossy', 'unexpected type');
    }
    case 'float': {
      if (typeof reader !== 'number') return out('lossy', 'unexpected type');
      return Object.is(reader, Number(server.text)) ? out('exact') : out('lossy', 'value differs');
    }
    case 'binary':
    case 'bit': {
      if (!Buffer.isBuffer(reader)) return out('lossy', 'not a Buffer');
      return reader.toString('hex').toUpperCase() === server.hex.toUpperCase() ? out('exact') : out('lossy', 'bytes differ');
    }
    case 'text': {
      if (Buffer.isBuffer(reader)) return out('lossy', 'reader returned raw bytes for a text column');
      if (typeof reader !== 'string') return out('lossy', 'unexpected type');
      const hex = Buffer.from(reader, 'utf8').toString('hex').toUpperCase();
      return hex === server.hex.toUpperCase() ? out('exact') : out('lossy', 'characters differ after conversion to utf8mb4');
    }
    case 'enum':
    case 'set':
      return typeof reader === 'string' && reader === server.text ? out('exact') : out('lossy', 'label differs');
    case 'json': {
      if (typeof reader === 'string' && jsType === 'string' && server.text === reader) return out('exact');
      if (typeof reader === 'string') {
        // strict profile gives text; the default profile gives a parsed value, a string only for a JSON string
        return mysqlJsonText(reader) === server.text ? out('lossy', 'a JSON string and a text result cannot be told apart') : out('lossy', 'text differs');
      }
      const again = mysqlJsonText(reader);
      return again === server.text ? out('lossy', 'parsed value: it prints the same, but a JS value cannot tell JSON integer, double, decimal or opaque types apart') : out('lossy', 'parsed value differs from the stored JSON');
    }
    case 'datetime':
    case 'timestamp':
    case 'date': {
      if (typeof reader === 'string') return reader === server.text ? out('exact') : out('lossy', 'text differs');
      if (reader instanceof Date) {
        if (Number.isNaN(reader.getTime())) return out('lossy', 'Invalid Date');
        const full = dateText(reader, kind, kind === 'timestamp');
        // A Date holds milliseconds only. Equal rendering means no digit was lost.
        const serverFull = kind === 'date' ? server.text : server.text.includes('.') ? server.text.padEnd(26, '0').slice(0, 26) : `${server.text}.000000`;
        return full.padEnd(serverFull.length, '0') === serverFull ? out('exact') : out('lossy', 'Date has millisecond precision or cannot hold the value');
      }
      return out('lossy', 'unexpected type');
    }
    case 'time':
      return typeof reader === 'string' && reader === server.text ? out('exact') : out('lossy', 'text differs');
    case 'year': {
      const r = typeof reader === 'number' ? pad(reader, 4) : String(reader);
      return r === server.text ? out('exact') : out('lossy', 'year value differs');
    }
  }
}
