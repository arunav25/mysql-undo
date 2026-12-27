import { canonicalJsonText, renderJsonb } from './json/jsonb.js';
import type { CellValue, ColumnInfo } from './types.js';

export interface ColumnDef {
  name: string;
  dataType: string;
  columnType: string;
  charset: string | null;
}

/** Charsets whose bytes are UTF-8 (ascii is a subset). A cell of such a column is text when the bytes are valid. */
const UTF_FAMILY = new Set(['utf8mb4', 'utf8mb3', 'utf8', 'ascii']);

/**
 * Charsets whose stored bytes are proven to round-trip (binlog bytes, write as `_<charset> X'..'`, read back as
 * bytes), on MySQL 8.0 and 8.4. A charset enters only when test/sdk/types-text.test.ts passes for it. The name
 * goes into SQL as an introducer, so it must come from this set and from the live schema, never from a plan file.
 */
export const PROVEN_CHARSETS: ReadonlySet<string> = new Set([
  ...UTF_FAMILY,
  'latin1', 'latin2', 'latin5', 'latin7', 'cp850', 'cp852', 'cp866', 'cp1250', 'cp1251', 'cp1256', 'cp1257',
  'koi8r', 'koi8u', 'greek', 'hebrew', 'tis620', 'macroman', 'armscii8',
  'sjis', 'cp932', 'ujis', 'eucjpms', 'euckr', 'gb2312', 'gbk', 'gb18030', 'big5',
  'utf16', 'utf16le', 'utf32', 'ucs2', 'dec8', 'geostd8', 'hp8', 'keybcs2', 'macce', 'swe7',
]);

const TEXT_TYPES = new Set(['char', 'varchar', 'tinytext', 'text', 'mediumtext', 'longtext']);
const BINARY_TYPES = new Set(['binary', 'varbinary', 'tinyblob', 'blob', 'mediumblob', 'longblob', 'bit']);
const INT_TYPES = new Set(['tinyint', 'smallint', 'mediumint', 'int', 'integer', 'year', 'float', 'double']);
const GEOMETRY = /^(multi|geometry|point|linestring|polygon)/;

/** True when the bytes are valid UTF-8 (so a JS string holds them exactly). */
export const isUtf8 = (b: Buffer): boolean => Buffer.from(b.toString('utf8'), 'utf8').equals(b);

/** Number of members of an ENUM or SET column type, from the live COLUMN_TYPE. 0 when it cannot be read. */
export function enumMemberCount(columnType: string): number {
  const m = /^(?:enum|set)\((.*)\)$/is.exec(columnType);
  return m?.[1] ? [...m[1].matchAll(/'((?:[^']|'')*)'/g)].length : 0;
}

/**
 * The members of an ENUM or SET from the live COLUMN_TYPE, in order, or null when the text does not parse.
 * Same quoting as enumMemberCount: `''` is a quote. A backslash pair is one backslash. Anything else that is not a
 * clean `'a','b'` list gives null, so a label is never guessed. For display only.
 */
export function enumMembers(columnType: string, kind?: 'enum' | 'set'): string[] | null {
  const m = /^(enum|set)\((.*)\)$/is.exec(columnType);
  if (!m || (kind && m[1]?.toLowerCase() !== kind)) return null;
  const body = m[2] ?? '';
  const out: string[] = [];
  let i = 0;
  while (i < body.length) {
    if (body[i] !== "'") return null;
    i++;
    let cur = '';
    for (;;) {
      const ch = body[i];
      if (ch === undefined) return null;
      if (ch === "'") {
        if (body[i + 1] === "'") {
          cur += "'";
          i += 2;
          continue;
        }
        i++;
        break;
      }
      if (ch === '\\') {
        if (body[i + 1] !== '\\') return null;
        cur += '\\';
        i += 2;
        continue;
      }
      cur += ch;
      i++;
    }
    out.push(cur);
    if (i === body.length) break;
    if (body[i] !== ',') return null;
    i++;
    if (i === body.length) return null;
  }
  return out.length > 0 ? out : null;
}

/** Label of an ENUM index, or undefined when it has none (index 0, out of range, type does not parse). */
export function enumLabel(columnType: string, index: number): string | undefined {
  if (!Number.isInteger(index) || index < 1) return undefined;
  return enumMembers(columnType, 'enum')?.[index - 1];
}

/** Labels of the bits set in a SET mask, or undefined when a bit has no member or the type does not parse. Empty mask: []. */
export function setLabels(columnType: string, mask: string): string[] | undefined {
  const members = enumMembers(columnType, 'set');
  if (!members || members.length > 64 || !/^\d{1,20}$/.test(mask)) return undefined;
  const bits = BigInt(mask);
  if (bits >> BigInt(members.length) !== 0n) return undefined;
  return members.filter((_, i) => ((bits >> BigInt(i)) & 1n) === 1n);
}

/** Column-level exactness. `unproven` types may still have values that are provably exact. */
export function classifyColumn(def: ColumnDef): Pick<ColumnInfo, 'exactness' | 'reason'> {
  const t = def.dataType.toLowerCase();
  if (TEXT_TYPES.has(t) && !(def.charset && PROVEN_CHARSETS.has(def.charset.toLowerCase()))) {
    return { exactness: 'unproven', reason: `the charset ${def.charset ?? '(none)'} is not proven exact` };
  }
  if ((t === 'enum' || t === 'set') && enumMemberCount(def.columnType) === 0) {
    return { exactness: 'unproven', reason: `the members of this ${t} column could not be read` };
  }
  if (t === 'json') return { exactness: 'unproven', reason: 'JSON is proven per value only' };
  if (t === 'geometry' || GEOMETRY.test(t)) return { exactness: 'unproven', reason: `${t} is not covered by the exactness tests` };
  return { exactness: 'exact' };
}

/**
 * Value-level check of what the reader returned. Returns a reason when the value is not proven exact, else null.
 * Also accepts a cell of the plan (text may be a string there).
 */
export function classifyValue(def: ColumnDef, raw: unknown): string | null {
  const t = def.dataType.toLowerCase();
  if (raw === null) return null;
  if (raw === undefined) return 'the reader gave no value (reader-gave-no-value)';
  const col = classifyColumn(def);
  if (col.exactness === 'unproven' && t !== 'json') return col.reason ?? 'not proven';
  if (t === 'enum') {
    if (typeof raw !== 'number' || !Number.isInteger(raw)) return 'enum-not-an-index';
    return raw === 0 ? 'enum-index-0: the stored value is the invalid-enum marker, not a label' : null;
  }
  if (t === 'set') return typeof raw === 'string' && /^\d{1,20}$/.test(raw) ? null : 'set-not-a-mask';
  if (t === 'year') return typeof raw === 'number' && (raw === 0 || (raw >= 1901 && raw <= 2155)) ? null : 'year-out-of-range';
  if (TEXT_TYPES.has(t)) {
    if (typeof raw === 'string') return UTF_FAMILY.has((def.charset ?? '').toLowerCase()) ? null : 'text-not-bytes';
    if (!Buffer.isBuffer(raw)) return 'text-not-bytes';
    if (UTF_FAMILY.has((def.charset ?? '').toLowerCase()) && !isUtf8(raw)) return 'invalid-utf8: the stored bytes are not valid text in this charset';
    return null;
  }
  if (t === 'json') {
    // The reader gives the stored document; a plan cell is its canonical text.
    if (Buffer.isBuffer(raw)) {
      const r = renderJsonb(raw);
      return r.ok ? null : r.reason;
    }
    return typeof raw === 'string' && canonicalJsonText(raw) === raw ? null : 'json-not-canonical';
  }
  return null;
}

/** Turns the reader's value into the documented CellValue. */
export function normalizeValue(def: ColumnDef, raw: unknown): CellValue {
  if (raw === null || raw === undefined) return null;
  const t = def.dataType.toLowerCase();
  if (t === 'bigint') {
    try {
      return BigInt(String(raw)).toString();
    } catch {
      return String(raw);
    }
  }
  if (t === 'json' && Buffer.isBuffer(raw)) {
    // Text when proven; otherwise an empty marker (the value is refused, and a big document is not kept).
    const r = renderJsonb(raw);
    return r.ok ? r.text : Buffer.alloc(0);
  }
  if (Buffer.isBuffer(raw)) {
    // A copy, so a cell does not keep the whole event packet alive.
    const own = Buffer.from(raw);
    if (TEXT_TYPES.has(t) && UTF_FAMILY.has((def.charset ?? '').toLowerCase()) && isUtf8(own)) return own.toString('utf8');
    return own;
  }
  if (typeof raw === 'number') return raw;
  if (typeof raw === 'string') {
    if (INT_TYPES.has(t) && !BINARY_TYPES.has(t)) return Number(raw);
    return raw;
  }
  if (typeof raw === 'bigint') return raw.toString();
  if (raw instanceof Date) return raw.toISOString();
  return JSON.stringify(raw);
}
