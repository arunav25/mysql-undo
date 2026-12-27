import type { CellValue, ColumnInfo } from '../types.js';
import { canonicalJsonText } from '../json/jsonb.js';
import { enumMemberCount, PROVEN_CHARSETS } from '../values.js';
import { quoteIdent, wellFormed } from './ident.js';

/** A value that cannot be written exactly. The plan turns it into a refusal. */
export class ValueError extends Error {}

export type ColumnClass = 'int' | 'bigint' | 'decimal' | 'float' | 'bytes' | 'text' | 'enum' | 'set' | 'year' | 'json' | 'date' | 'datetime' | 'time' | 'unsupported';

const CLASSES: Record<string, ColumnClass> = {
  tinyint: 'int', smallint: 'int', mediumint: 'int', int: 'int', integer: 'int', year: 'year',
  bigint: 'bigint',
  decimal: 'decimal', numeric: 'decimal',
  float: 'float', double: 'float', real: 'float',
  bit: 'bytes', binary: 'bytes', varbinary: 'bytes', tinyblob: 'bytes', blob: 'bytes', mediumblob: 'bytes', longblob: 'bytes',
  char: 'text', varchar: 'text', tinytext: 'text', text: 'text', mediumtext: 'text', longtext: 'text', enum: 'enum', set: 'set',
  json: 'json',
  date: 'date', datetime: 'datetime', timestamp: 'datetime', time: 'time',
};

export const classOf = (col: Pick<ColumnInfo, 'dataType'>): ColumnClass => CLASSES[col.dataType.toLowerCase()] ?? 'unsupported';

const SAFE_TEXT = /^[A-Za-z0-9 _.,:@#%&()+*<=>!?$^|~/-]*$/;
const DECIMAL = /^-?\d+(\.\d+)?$/;
const BIGINT = /^-?\d+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATETIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,6})?$/;
const TIME = /^-?\d{1,3}:\d{2}:\d{2}(\.\d{1,6})?$/;

const fail = (col: ColumnInfo, what: string): never => {
  throw new ValueError(`${col.name}: value is not ${what}`);
};

const hex = (b: Buffer) => `X'${b.toString('hex')}'`;
const utf8Hex = (s: string) => `_utf8mb4 ${hex(Buffer.from(s, 'utf8'))}`;
const MAX_SET_MASK = 2n ** 64n;

/** The charset of a column as an SQL introducer. It comes from the live schema and must be a proven name. */
function introducer(col: ColumnInfo): string {
  const cs = (col.charset ?? '').toLowerCase();
  if (!/^[a-z0-9_]+$/.test(cs) || !PROVEN_CHARSETS.has(cs)) return fail(col, 'in a proven charset');
  return `_${cs}`;
}

/** SQL literal for a value of a column. Never uses a backslash, so it holds under every sql_mode. */
export function literalFor(col: ColumnInfo, v: CellValue): string {
  if (v === null) return 'NULL';
  switch (classOf(col)) {
    case 'int':
      return typeof v === 'number' && Number.isSafeInteger(v) ? String(v) : fail(col, 'an integer');
    case 'bigint':
      return typeof v === 'string' && BIGINT.test(v) ? v : fail(col, 'a decimal integer string');
    case 'decimal':
      return typeof v === 'string' && DECIMAL.test(v) ? v : fail(col, 'a decimal string');
    case 'float':
      if (typeof v !== 'number' || !Number.isFinite(v)) return fail(col, 'a finite number');
      return Object.is(v, -0) ? '-0e0' : v.toExponential();
    case 'bytes':
      return Buffer.isBuffer(v) ? hex(v) : fail(col, 'binary');
    case 'enum': {
      const members = enumMemberCount(col.type);
      return typeof v === 'number' && Number.isInteger(v) && v >= 1 && members > 0 && v <= members ? String(v) : fail(col, 'a valid enum index');
    }
    case 'set': {
      const members = enumMemberCount(col.type);
      if (typeof v !== 'string' || !/^\d{1,20}$/.test(v) || members === 0) return fail(col, 'a valid set mask');
      return BigInt(v) < 2n ** BigInt(members) && BigInt(v) < MAX_SET_MASK ? v : fail(col, 'a valid set mask');
    }
    case 'year':
      return typeof v === 'number' && (v === 0 || (v >= 1901 && v <= 2155)) ? String(v) : fail(col, 'a valid year');
    case 'json':
      return typeof v === 'string' && canonicalJsonText(v) === v ? `CAST(${utf8Hex(v)} AS JSON)` : fail(col, 'a JSON document in the canonical form');
    case 'text':
      if (Buffer.isBuffer(v)) return `${introducer(col)} ${hex(v)}`;
      if (typeof v !== 'string' || !wellFormed(v)) return fail(col, 'valid text');
      return SAFE_TEXT.test(v) ? `'${v}'` : utf8Hex(v);
    case 'date':
      return typeof v === 'string' && DATE.test(v) ? `'${v}'` : fail(col, 'a date string');
    case 'datetime':
      return typeof v === 'string' && DATETIME.test(v) ? `'${v}'` : fail(col, 'a datetime string');
    case 'time':
      return typeof v === 'string' && TIME.test(v) ? `'${v}'` : fail(col, 'a time string');
    default:
      return fail(col, `supported (type ${col.dataType})`);
  }
}

/**
 * True when the column equals the value in every byte. Text and binary compare as bytes, so a collation never
 * makes two different values equal. Numbers and temporal values are exact in the server already.
 */
export function exactPredicate(col: ColumnInfo, v: CellValue): string {
  const id = quoteIdent(col.name);
  if (v === null) return `${id} IS NULL`;
  const lit = literalFor(col, v);
  switch (classOf(col)) {
    case 'enum':
    case 'set':
    case 'year':
      // The index, mask or year as an unsigned integer (a SET mask reaches 2^64-1): never a label, never a collation, never a double.
      return `CAST(${id} AS UNSIGNED) <=> CAST(${lit} AS UNSIGNED)`;
    case 'json':
      // The server's own text of the stored document, compared as bytes. Never JSON equality.
      return `CAST(CAST(${id} AS CHAR) AS BINARY) <=> ${hex(Buffer.from(v as string, 'utf8'))}`;
    case 'text':
      return Buffer.isBuffer(v)
        ? `CAST(${id} AS BINARY) <=> ${hex(v)}`
        : `CAST(CONVERT(${id} USING utf8mb4) AS BINARY) <=> ${hex(Buffer.from(v as string, 'utf8'))}`;
    case 'bytes':
      return `CAST(${id} AS BINARY) <=> ${lit}`;
    default:
      return `${id} <=> ${lit}`;
  }
}

/** Equality as the server sees it (collation applies). Finds the row that would collide in a unique index. */
export function looseEquals(col: ColumnInfo, v: CellValue): string {
  const id = quoteIdent(col.name);
  if (classOf(col) === 'json') throw new ValueError(`${col.name}: JSON cannot be part of a row key`);
  return v === null ? `${id} IS NULL` : `${id} <=> ${literalFor(col, v)}`;
}

export function cellsEqual(a: CellValue, b: CellValue): boolean {
  if (a === null || b === null) return a === b;
  if (Buffer.isBuffer(a) || Buffer.isBuffer(b)) return Buffer.isBuffer(a) && Buffer.isBuffer(b) && a.equals(b);
  return Object.is(a, b);
}

/** Stable text for a value, for maps. Different values never share it. */
export function canon(v: CellValue): string {
  if (v === null) return 'N';
  if (Buffer.isBuffer(v)) return `x${v.toString('hex')}`;
  if (typeof v === 'number') return `n${Object.is(v, -0) ? '-0' : String(v)}`;
  return `s${v}`;
}

/** For messages: a short form. Binary shows as hex, text as JSON. */
export function display(v: CellValue): string {
  if (v === null) return 'NULL';
  if (Buffer.isBuffer(v)) return `0x${v.toString('hex')}`;
  return typeof v === 'number' ? String(v) : JSON.stringify(v.length > 64 ? `${v.slice(0, 64)}...` : v);
}
