import { ArgumentError } from './errors.js';

export interface ParsedTable {
  schema: string | undefined;
  table: string;
}

const UNIT_MS = { s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

function checkIdent(name: string, what: string): string {
  if (name.length === 0 || name.length > 64 || name.includes('\0')) {
    throw new ArgumentError(`${what} must be 1 to 64 characters and hold no NUL`);
  }
  return name;
}

/** `name` or `schema.name`. Other characters are legal and reach SQL only through escaping. */
export function parseTable(input: string): ParsedTable {
  if (typeof input !== 'string') throw new ArgumentError('table must be a string');
  const parts = input.split('.');
  if (parts.length > 2) throw new ArgumentError('table must be "name" or "schema.name"');
  if (parts.length === 2) return { schema: checkIdent(parts[0] ?? '', 'schema'), table: checkIdent(parts[1] ?? '', 'table') };
  return { schema: undefined, table: checkIdent(input, 'table') };
}

/** Returns the window length in milliseconds, or the Date as given. */
export function parseSince(since: string | Date, nowMs: number): { cutoffMs: number; label: string } {
  if (since instanceof Date) {
    if (Number.isNaN(since.getTime()) || since.getTime() > nowMs) {
      throw new ArgumentError('`since` must be a valid Date in the past');
    }
    return { cutoffMs: since.getTime(), label: since.toISOString() };
  }
  const m = typeof since === 'string' ? /^(\d{1,9})(s|m|h|d)$/.exec(since) : null;
  if (!m || Number(m[1]) === 0) {
    throw new ArgumentError('`since` must look like 30s, 10m, 2h or 1d, or be a past Date');
  }
  const unit = UNIT_MS[m[2] as keyof typeof UNIT_MS];
  return { cutoffMs: nowMs - Number(m[1]) * unit, label: since };
}

export interface ConnectionConfig {
  host: string;
  port: number;
  user: string;
  password: string;
  database: string | undefined;
}

/** A raw `%` that is not an escape is kept as it is. */
function decode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

export function parseUri(uri: string): ConnectionConfig {
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    // Never echo the input: it may hold a password.
    throw new ArgumentError('uri is not a valid URL; expected mysql://user:password@host:port/database');
  }
  if (u.protocol !== 'mysql:') throw new ArgumentError('uri must start with mysql://');
  if (!u.hostname) throw new ArgumentError('uri has no host');
  const database = decode(u.pathname.replace(/^\//, ''));
  return {
    // An IPv6 literal is bracketed in a URL and bare for a socket.
    host: u.hostname.replace(/^\[(.*)\]$/, '$1'),
    port: Number(u.port || 3306),
    user: decode(u.username),
    password: decode(u.password),
    database: database || undefined,
  };
}

export const DEFAULT_MAX_MEMORY_BYTES = 268_435_456;
export const MIN_MAX_MEMORY_BYTES = 1_048_576;
export const DEFAULT_TIMEOUT_MS = 120_000;

export function checkMemoryOption(v: number | undefined): number {
  if (v === undefined) return DEFAULT_MAX_MEMORY_BYTES;
  if (!Number.isInteger(v) || v < MIN_MAX_MEMORY_BYTES) {
    throw new ArgumentError(`maxMemoryBytes must be an integer of at least ${MIN_MAX_MEMORY_BYTES} (1 MiB)`);
  }
  return v;
}
