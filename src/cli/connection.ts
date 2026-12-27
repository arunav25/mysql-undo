import { isIPv6 } from 'node:net';
import type { Io } from './io.js';
import { UsageError } from './options.js';

export interface ConnFlags {
  host?: string;
  port?: number;
  user?: string;
  database?: string;
  password?: string;
  passwordPrompt?: boolean;
  tls?: boolean;
  allowPublicKeyRetrieval?: boolean;
}

export interface Resolved {
  /** Holds the password. Passed to the SDK and nowhere else: never printed, never logged. */
  uri: string;
  tls: boolean;
  allowPublicKeyRetrieval: boolean;
  /** True when `--password` was used. */
  passwordFlagUsed: boolean;
}

const bad = (flag: string, why: string, hint?: string): UsageError => new UsageError(`${flag} ${why}`, hint);

/** The host as it goes into a URL: IPv6 literals get brackets. Anything that is not a plain host name or IP address is refused. */
function urlHost(raw: string): string {
  if (raw.trim() === '') throw bad('--host', 'is empty');
  const inner = /^\[(.*)\]$/.exec(raw)?.[1];
  const v6 = inner ?? raw;
  if (v6.includes(':')) {
    if (!v6.includes('%') && isIPv6(v6)) return `[${v6}]`;
    const port = /^[^:\s/]+:(\d+)$/.exec(raw);
    if (port) throw bad('--host', 'takes a host name only, without a port', `Use --host <name> --port ${port[1]}`);
    throw bad('--host', 'is not a host name or an IP address', 'An IPv6 address looks like ::1 or [::1]; a port goes in --port');
  }
  if (inner !== undefined || !/^[A-Za-z0-9._-]+$/.test(raw)) {
    throw bad('--host', 'must be a host name or an IP address: no port, path, user part, spaces or other characters');
  }
  return raw;
}

const enc = (flag: string, value: string): string => {
  if (value === '') throw bad(flag, 'is empty', flag === '--password' ? 'For an account without a password, use DATABASE_URL=mysql://user@host/db' : undefined);
  try {
    return encodeURIComponent(value);
  } catch {
    throw bad(flag, 'holds a character that cannot be sent (an unpaired surrogate)');
  }
};

const decoded = (s: string): string => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/**
 * Parses the finished URL again and compares it with what was asked. The URL setters ignore a value they cannot parse,
 * so a flag could silently fall back to the URL's value. A flag is used exactly, or refused: never replaced.
 */
function verifyFlags(uri: string, flags: ConnFlags, host: string | undefined): void {
  const back = new URL(uri);
  const ok =
    (host === undefined || back.hostname === new URL(`mysql://${host}`).hostname) &&
    (flags.port === undefined || back.port === String(flags.port)) &&
    (flags.user === undefined || decoded(back.username) === flags.user) &&
    (flags.database === undefined || decoded(back.pathname.replace(/^\//, '')) === flags.database) &&
    (flags.password === undefined || decoded(back.password) === flags.password);
  if (!ok) throw new UsageError('A connection flag could not be used exactly as given.', 'Check --host, --port, --user, --database and --password for unusual characters');
}

/** DATABASE_URL first, then the flags on top of it. A flag wins over the same part of the URL, or is refused. */
export async function resolveConnection(flags: ConnFlags, io: Io): Promise<Resolved> {
  const envUrl = io.env.DATABASE_URL;
  const base = envUrl !== undefined && envUrl !== '' ? envUrl : undefined;
  if (base === undefined && flags.host === undefined && flags.user === undefined) {
    throw new UsageError('No connection given.', 'Set DATABASE_URL=mysql://user@host/db, or use --host --user --database');
  }
  // Check every flag before anything else is built or asked.
  const host = flags.host === undefined ? undefined : urlHost(flags.host);
  const user = flags.user === undefined ? undefined : enc('--user', flags.user);
  const database = flags.database === undefined ? undefined : enc('--database', flags.database);
  const password = flags.password === undefined ? undefined : enc('--password', flags.password);
  let url: URL;
  try {
    url = new URL(base ?? 'mysql://localhost');
  } catch {
    // Never echo the input: it may hold a password.
    throw new UsageError('DATABASE_URL is not a valid URL.', 'Expected mysql://user:password@host:port/database');
  }
  if (url.protocol !== 'mysql:') throw new UsageError('DATABASE_URL must start with mysql://');
  if (host !== undefined) url.hostname = host;
  if (flags.port !== undefined) url.port = String(flags.port);
  if (user !== undefined) url.username = user;
  if (database !== undefined) url.pathname = `/${database}`;
  if (password !== undefined) url.password = password;
  let typed: string | undefined;
  if (flags.passwordPrompt) {
    const answer = await io.prompter.hidden('Password: ');
    if (answer === null) throw new UsageError('--password-prompt needs a terminal.', 'Use DATABASE_URL instead');
    if (answer === '') throw bad('The password', 'is empty', 'For an account without a password, use DATABASE_URL=mysql://user@host/db');
    typed = answer;
    url.password = encodeURIComponent(answer);
  }
  const uri = url.toString();
  verifyFlags(uri, { ...flags, ...(typed !== undefined ? { password: typed } : {}) }, host);
  return {
    uri,
    tls: flags.tls === true,
    allowPublicKeyRetrieval: flags.allowPublicKeyRetrieval === true,
    passwordFlagUsed: flags.password !== undefined,
  };
}

export const PASSWORD_FLAG_WARNING = 'warning: --password is visible in process lists and shell history. Use DATABASE_URL or --password-prompt.';
