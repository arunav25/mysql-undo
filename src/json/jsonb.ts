import { wellFormed } from '../plan/ident.js';

// Renders MySQL's binary JSON as the text that `CAST(col AS CHAR)` prints, and checks that a text is in that form.
// No JavaScript object or Number holds a JSON value, so key order, integer width and double digits stay as stored.
// Anything that is not proven to be written back exactly is refused with a named reason (never approximated).

export const JSON_MAX_DEPTH = 100; // MySQL's JSON_DOCUMENT_MAX_DEPTH
export const JSON_MAX_DOC_BYTES = 1 << 20; // binary document
export const JSON_MAX_TEXT_BYTES = 4 << 20; // rendered text

export type JsonRefusal =
  | 'json-too-large'
  | 'json-too-deep'
  | 'json-malformed'
  | 'json-opaque-value'
  | 'json-decimal'
  | 'json-integer-kind'
  | 'json-double-unproven'
  | 'json-key-order-unproven';

export type JsonRender = { ok: true; text: string } | { ok: false; reason: JsonRefusal };

class Refuse extends Error {
  constructor(readonly reason: JsonRefusal) {
    super(reason);
  }
}

type Node =
  | { k: 'obj'; members: Array<[Buffer, Node]> }
  | { k: 'arr'; items: Node[] }
  | { k: 'str'; bytes: Buffer }
  | { k: 'int'; text: string }
  | { k: 'dbl'; value: number }
  | { k: 'lit'; text: 'null' | 'true' | 'false' };

const T = {
  SMALL_OBJECT: 0x00, LARGE_OBJECT: 0x01, SMALL_ARRAY: 0x02, LARGE_ARRAY: 0x03, LITERAL: 0x04,
  INT16: 0x05, UINT16: 0x06, INT32: 0x07, UINT32: 0x08, INT64: 0x09, UINT64: 0x0a, DOUBLE: 0x0b, STRING: 0x0c, OPAQUE: 0x0f,
} as const;
const NEWDECIMAL = 246;

const malformed = (): never => {
  throw new Refuse('json-malformed');
};

const utf8 = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function decodeUtf8(b: Buffer): string {
  try {
    return utf8.decode(b);
  } catch {
    return malformed();
  }
}

// ---- Rendering rules (from MySQL's Json_dom::print and double_quote) ----

/** Escapes as MySQL does: `"` `\` and bytes below 0x20 only. Everything else stays as UTF-8. */
export function quoteJsonString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const c = ch.codePointAt(0) as number;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (c === 0x08) out += '\\b';
    else if (c === 0x0c) out += '\\f';
    else if (c === 0x0a) out += '\\n';
    else if (c === 0x0d) out += '\\r';
    else if (c === 0x09) out += '\\t';
    else if (c < 0x20) out += `\\u${c.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

/**
 * The server's text for a double, only inside the band the tests prove: finite, 1e-5 <= |x| < 1e15 (or zero),
 * at most 15 significant digits. Within it the text is the shortest round-trip digits in plain notation, with
 * `.0` for a whole number. Up to 15 digits the server's own parser reads the text back to the same double; with
 * 16 or 17 digits it may not (it does not parse at full precision), so those are refused.
 */
export function renderDouble(x: number): string | null {
  if (!Number.isFinite(x)) return null;
  if (x === 0) return Object.is(x, -0) ? '-0.0' : '0.0';
  const abs = Math.abs(x);
  if (abs < 1e-5 || abs >= 1e15) return null;
  const [mant, exp] = abs.toExponential().split('e') as [string, string];
  const digits = mant.replace('.', '');
  if (digits.length > 15) return null;
  const point = Number(exp) + 1; // digits before the decimal point
  let body: string;
  if (point <= 0) body = `0.${'0'.repeat(-point)}${digits}`;
  else if (point >= digits.length) body = `${digits}${'0'.repeat(point - digits.length)}.0`;
  else body = `${digits.slice(0, point)}.${digits.slice(point)}`;
  return x < 0 ? `-${body}` : body;
}

const keyCompare = (a: Buffer, b: Buffer) => (a.length !== b.length ? a.length - b.length : Buffer.compare(a, b));

function render(root: Node): string {
  const parts: string[] = [];
  let size = 0;
  const push = (s: string) => {
    size += s.length;
    if (size > JSON_MAX_TEXT_BYTES) throw new Refuse('json-too-large');
    parts.push(s);
  };
  const walk = (n: Node): void => {
    switch (n.k) {
      case 'lit':
      case 'int':
        return push(n.text);
      case 'dbl': {
        const t = renderDouble(n.value);
        if (t === null) throw new Refuse('json-double-unproven');
        return push(t);
      }
      case 'str':
        return push(quoteJsonString(decodeUtf8(n.bytes)));
      case 'arr':
        push('[');
        n.items.forEach((x, i) => {
          if (i > 0) push(', ');
          walk(x);
        });
        return push(']');
      case 'obj':
        push('{');
        n.members.forEach(([key, v], i) => {
          if (i > 0) push(', ');
          push(quoteJsonString(decodeUtf8(key)));
          push(': ');
          walk(v);
        });
        return push('}');
    }
  };
  walk(root);
  return parts.join('');
}

// ---- Binary document reader ----

class Doc {
  constructor(readonly b: Buffer) {}
  u8(at: number): number {
    if (at < 0 || at >= this.b.length) return malformed();
    return this.b[at] as number;
  }
  u16(at: number): number {
    if (at < 0 || at + 2 > this.b.length) return malformed();
    return this.b.readUInt16LE(at);
  }
  u32(at: number): number {
    if (at < 0 || at + 4 > this.b.length) return malformed();
    return this.b.readUInt32LE(at);
  }
  slice(at: number, len: number): Buffer {
    if (at < 0 || len < 0 || at + len > this.b.length) return malformed();
    return this.b.subarray(at, at + len);
  }
  /** 7-bit variable length (at most 5 bytes). Returns the length and the position after it. */
  varint(at: number): [number, number] {
    let len = 0;
    for (let i = 0; i < 5; i++) {
      const byte = this.u8(at + i);
      len += (byte & 0x7f) * 2 ** (7 * i);
      if ((byte & 0x80) === 0) return len > 0xffffffff ? malformed() : [len, at + i + 1];
    }
    return malformed();
  }
}

/**
 * The tag MySQL's own JSON parser gives an integer written as text: 0..2^32-1 and negatives become a signed integer of
 * the smallest width, anything above 2^32-1 an unsigned 64-bit one. A stored integer with another tag (for example
 * CAST(5 AS UNSIGNED) inside a document) would come back with different bytes when written from text, so it is refused.
 */
function parsedTag(v: bigint): number {
  if (v > 4294967295n) return T.UINT64;
  if (v >= -32768n && v <= 32767n) return T.INT16;
  if (v >= -2147483648n && v <= 2147483647n) return T.INT32;
  return T.INT64;
}

function integer(v: bigint, tag: number): Node {
  if (parsedTag(v) !== tag) throw new Refuse('json-integer-kind');
  return { k: 'int', text: v.toString() };
}

function scalar(d: Doc, type: number, at: number): Node {
  switch (type) {
    case T.INT16:
      return integer(BigInt(d.slice(at, 2).readInt16LE(0)), type);
    case T.UINT16:
      return integer(BigInt(d.slice(at, 2).readUInt16LE(0)), type);
    case T.INT32:
      return integer(BigInt(d.slice(at, 4).readInt32LE(0)), type);
    case T.UINT32:
      return integer(BigInt(d.slice(at, 4).readUInt32LE(0)), type);
    case T.INT64:
      return integer(d.slice(at, 8).readBigInt64LE(0), type);
    case T.UINT64:
      return integer(d.slice(at, 8).readBigUInt64LE(0), type);
    case T.DOUBLE:
      return { k: 'dbl', value: d.slice(at, 8).readDoubleLE(0) };
    case T.STRING: {
      const [len, start] = d.varint(at);
      return { k: 'str', bytes: d.slice(start, len) };
    }
    case T.OPAQUE:
      throw new Refuse(d.u8(at) === NEWDECIMAL ? 'json-decimal' : 'json-opaque-value');
    default:
      return malformed();
  }
}

function container(d: Doc, base: number, isObject: boolean, large: boolean, depth: number): Node {
  if (depth > JSON_MAX_DEPTH) throw new Refuse('json-too-deep');
  const off = large ? 4 : 2;
  const read = (at: number) => (large ? d.u32(at) : d.u16(at));
  const count = read(base);
  const bytes = read(base + off);
  const end = base + bytes;
  if (end > d.b.length || bytes < 2 * off) return malformed();
  const keyEntry = off + 2;
  const valueEntry = 1 + off;
  const keysAt = base + 2 * off;
  const valuesAt = keysAt + (isObject ? count * keyEntry : 0);
  const dataAt = valuesAt + count * valueEntry;
  if (dataAt > end) return malformed();

  const value = (i: number): Node => {
    const at = valuesAt + i * valueEntry;
    const type = d.u8(at);
    if (type === T.LITERAL) {
      const lit = d.u8(at + 1);
      return { k: 'lit', text: lit === 0 ? 'null' : lit === 1 ? 'true' : lit === 2 ? 'false' : malformed() };
    }
    if (type === T.INT16 || type === T.UINT16 || (large && (type === T.INT32 || type === T.UINT32))) return scalar(d, type, at + 1);
    const where = base + read(at + 1);
    if (where < dataAt || where >= end) return malformed();
    if (type === T.SMALL_OBJECT || type === T.LARGE_OBJECT || type === T.SMALL_ARRAY || type === T.LARGE_ARRAY) {
      return container(d, where + 0, type === T.SMALL_OBJECT || type === T.LARGE_OBJECT, type === T.LARGE_OBJECT || type === T.LARGE_ARRAY, depth + 1);
    }
    return scalar(d, type, where);
  };

  if (!isObject) return { k: 'arr', items: Array.from({ length: count }, (_, i) => value(i)) };
  const members: Array<[Buffer, Node]> = [];
  for (let i = 0; i < count; i++) {
    const at = keysAt + i * keyEntry;
    const where = base + read(at);
    const len = d.u16(at + off);
    if (where < dataAt || where + len > end) return malformed();
    const key = d.slice(where, len);
    const prev = members[i - 1];
    if (prev && keyCompare(prev[0], key) >= 0) throw new Refuse('json-key-order-unproven');
    members.push([key, value(i)]);
  }
  return { k: 'obj', members };
}

/** The text MySQL prints for a stored JSON document, or the reason this document is not proven exact. */
export function renderJsonb(doc: Buffer): JsonRender {
  try {
    if (doc.length > JSON_MAX_DOC_BYTES) throw new Refuse('json-too-large');
    const d = new Doc(doc);
    const type = d.u8(0);
    let node: Node;
    if (type === T.SMALL_OBJECT || type === T.LARGE_OBJECT || type === T.SMALL_ARRAY || type === T.LARGE_ARRAY) {
      node = container(d, 1, type === T.SMALL_OBJECT || type === T.LARGE_OBJECT, type === T.LARGE_OBJECT || type === T.LARGE_ARRAY, 1);
    } else if (type === T.LITERAL) {
      const lit = d.u8(1);
      node = { k: 'lit', text: lit === 0 ? 'null' : lit === 1 ? 'true' : lit === 2 ? 'false' : malformed() };
    } else {
      node = scalar(d, type, 1);
    }
    return { ok: true, text: render(node) };
  } catch (e) {
    if (e instanceof Refuse) return { ok: false, reason: e.reason };
    if (e instanceof RangeError) return { ok: false, reason: 'json-malformed' };
    throw e;
  }
}

// ---- Canonical text check (a JSON cell loaded from a plan file) ----

/** Strict JSON parser that keeps key order and number kind. Returns null for anything it does not accept. */
function parseText(text: string): Node | null {
  let i = 0;
  const ws = () => {
    while (text[i] === ' ' || text[i] === '\n' || text[i] === '\t' || text[i] === '\r') i++;
  };
  const string = (): Buffer | null => {
    if (text[i] !== '"') return null;
    let s = '';
    i++;
    for (;;) {
      const ch = text[i++];
      if (ch === undefined || ch.charCodeAt(0) < 0x20) return null;
      if (ch === '"') break;
      if (ch !== '\\') {
        s += ch;
        continue;
      }
      const e = text[i++];
      const simple: Record<string, string> = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
      if (e !== undefined && e in simple) s += simple[e];
      else if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(text.slice(i, i + 4))) {
        s += String.fromCharCode(parseInt(text.slice(i, i + 4), 16));
        i += 4;
      } else return null;
    }
    return wellFormed(s) ? Buffer.from(s, 'utf8') : null;
  };
  const value = (depth: number): Node | null => {
    if (depth > JSON_MAX_DEPTH) return null;
    ws();
    const ch = text[i];
    if (ch === '{') {
      i++;
      const members: Array<[Buffer, Node]> = [];
      ws();
      if (text[i] === '}') return (i++, { k: 'obj', members });
      for (;;) {
        ws();
        const key = string();
        if (!key) return null;
        ws();
        if (text[i++] !== ':') return null;
        const v = value(depth + 1);
        if (!v) return null;
        members.push([key, v]);
        ws();
        const sep = text[i++];
        if (sep === '}') return { k: 'obj', members };
        if (sep !== ',') return null;
      }
    }
    if (ch === '[') {
      i++;
      const items: Node[] = [];
      ws();
      if (text[i] === ']') return (i++, { k: 'arr', items });
      for (;;) {
        const v = value(depth + 1);
        if (!v) return null;
        items.push(v);
        ws();
        const sep = text[i++];
        if (sep === ']') return { k: 'arr', items };
        if (sep !== ',') return null;
      }
    }
    if (ch === '"') {
      const s = string();
      return s ? { k: 'str', bytes: s } : null;
    }
    for (const lit of ['null', 'true', 'false'] as const) {
      if (text.startsWith(lit, i)) return (i += lit.length, { k: 'lit', text: lit });
    }
    const m = /^-?(?:0|[1-9]\d*)(\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i, i + 400));
    if (!m) return null;
    i += m[0].length;
    if (m[1] === undefined && !/[eE]/.test(m[0])) {
      const n = BigInt(m[0]);
      return n >= -(2n ** 63n) && n < 2n ** 64n ? { k: 'int', text: n.toString() } : null;
    }
    return { k: 'dbl', value: Number(m[0]) };
  };
  const root = value(1);
  ws();
  return root && i === text.length ? root : null;
}

/** Returns the text when it is exactly what MySQL prints for the document it parses to, else null. */
export function canonicalJsonText(text: string): string | null {
  if (text.length > JSON_MAX_TEXT_BYTES) return null;
  try {
    const root = parseText(text);
    if (!root) return null;
    const checkOrder = (n: Node): boolean => {
      if (n.k === 'arr') return n.items.every(checkOrder);
      if (n.k !== 'obj') return true;
      return n.members.every(([k, v], i) => (i === 0 || keyCompare((n.members[i - 1] as [Buffer, Node])[0], k) < 0) && checkOrder(v));
    };
    if (!checkOrder(root)) return null;
    return render(root) === text ? text : null;
  } catch (e) {
    if (e instanceof Refuse) return null;
    throw e;
  }
}
