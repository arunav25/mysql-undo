import { parseArgs } from 'node:util';
import { parseSince, parseTable } from '../args.js';
import { ArgumentError } from '../errors.js';
import type { ConnFlags } from './connection.js';

/** A mistake in the command line. Exit code 3, found before any connection. */
export class UsageError extends Error {
  readonly hint: string | undefined;
  constructor(message: string, hint?: string) {
    super(message);
    this.name = 'UsageError';
    this.hint = hint;
  }
}

export type Command = 'list' | 'apply' | 'doctor';

export interface Common extends ConnFlags {
  json: boolean;
  debug: boolean;
  timeoutMs: number | undefined;
  maxMemoryBytes: number | undefined;
}

export interface ListArgs extends Common {
  command: 'list';
  last: string;
  table: string | undefined;
  /** Numbers of the list, or transaction ids (`binlog.000001:120-480`). */
  choose: Array<number | string> | undefined;
  outDir: string | undefined;
  maxTables: number | undefined;
}
export interface ApplyArgs extends Common {
  command: 'apply';
  planFile: string;
  yes: boolean;
}
export interface DoctorArgs extends Common {
  command: 'doctor';
}
export type Parsed = ListArgs | ApplyArgs | DoctorArgs;
export type Request = { help: 'main' | 'apply' | 'doctor' } | { version: true } | Parsed;

const CONNECTION = {
  host: { type: 'string' },
  port: { type: 'string' },
  user: { type: 'string' },
  database: { type: 'string' },
  password: { type: 'string' },
  'password-prompt': { type: 'boolean' },
  tls: { type: 'boolean' },
  'allow-public-key-retrieval': { type: 'boolean' },
  timeout: { type: 'string' },
  'max-memory-mb': { type: 'string' },
  json: { type: 'boolean' },
  debug: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

const OPTIONS = {
  list: { ...CONNECTION, last: { type: 'string' }, table: { type: 'string' }, choose: { type: 'string' }, 'out-dir': { type: 'string' }, 'max-tables': { type: 'string' }, version: { type: 'boolean' } },
  apply: { ...CONNECTION, yes: { type: 'boolean' } },
  doctor: { ...CONNECTION },
} as const;

/** True when `--json` is anywhere in the arguments. Used to render a usage error, which comes before parsing is done. */
export const wantsJson = (argv: string[]): boolean => argv.includes('--json');

/** The command is the first argument. Without one, the command is the listing. */
export function commandOf(argv: string[]): Command {
  const first = argv[0];
  return first === 'apply' || first === 'doctor' ? first : 'list';
}

function integer(name: string, text: string | undefined, min: number, max: number): number | undefined {
  if (text === undefined) return undefined;
  if (!/^\d{1,9}$/.test(text) || Number(text) < min || Number(text) > max) throw new UsageError(`${name} must be a whole number from ${min} to ${max}`);
  return Number(text);
}

export function parseCommandLine(argv: string[]): Request {
  const command = commandOf(argv);
  const args = command === 'list' ? argv : argv.slice(1);
  let values: Record<string, string | boolean | undefined>;
  let positionals: string[];
  try {
    const r = parseArgs({ args, options: OPTIONS[command], strict: true, allowPositionals: true });
    values = r.values as Record<string, string | boolean | undefined>;
    positionals = r.positionals;
  } catch (err) {
    throw new UsageError(String((err as Error).message).split('\n')[0] ?? 'bad arguments', 'Try: mysql-undo --help');
  }
  if (values.help) return { help: command === 'list' ? 'main' : command };
  if (values.version) return { version: true };

  const common: Common = {
    json: values.json === true,
    debug: values.debug === true,
    timeoutMs: (() => {
      const s = integer('--timeout', values.timeout as string | undefined, 1, 86_400);
      return s === undefined ? undefined : s * 1000;
    })(),
    maxMemoryBytes: (() => {
      const m = integer('--max-memory-mb', values['max-memory-mb'] as string | undefined, 1, 65_536);
      return m === undefined ? undefined : m * 1_048_576;
    })(),
    ...connectionFlags(values),
  };

  if (command === 'doctor') {
    if (positionals.length > 0) throw new UsageError('doctor takes no arguments');
    return { command, ...common };
  }
  if (command === 'apply') {
    if (positionals.length !== 1) throw new UsageError('apply needs one argument: the plan file', 'Usage: mysql-undo apply <plan-file>');
    return { command, ...common, planFile: positionals[0] as string, yes: values.yes === true };
  }
  if (positionals.length > 0) throw new UsageError('unexpected argument; to apply a plan use: mysql-undo apply <plan-file>');
  const last = values.last as string | undefined;
  if (last === undefined) throw new UsageError('--last is required', 'Example: mysql-undo --last 10m --table users');
  try {
    parseSince(last, Date.now());
    if (values.table !== undefined) parseTable(values.table as string);
  } catch (err) {
    if (err instanceof ArgumentError) throw new UsageError(err.message, err.hint);
    throw err;
  }
  return {
    command,
    ...common,
    last,
    table: values.table as string | undefined,
    choose: parseChoose(values.choose as string | undefined),
    outDir: values['out-dir'] as string | undefined,
    maxTables: integer('--max-tables', values['max-tables'] as string | undefined, 1, 500),
  };
}

function connectionFlags(v: Record<string, string | boolean | undefined>): ConnFlags {
  const port = integer('--port', v.port as string | undefined, 1, 65_535);
  if (v.password !== undefined && v['password-prompt'] === true) throw new UsageError('use --password or --password-prompt, not both');
  return {
    ...(v.host !== undefined ? { host: v.host as string } : {}),
    ...(port !== undefined ? { port } : {}),
    ...(v.user !== undefined ? { user: v.user as string } : {}),
    ...(v.database !== undefined ? { database: v.database as string } : {}),
    ...(v.password !== undefined ? { password: v.password as string } : {}),
    passwordPrompt: v['password-prompt'] === true,
    tls: v.tls === true,
    allowPublicKeyRetrieval: v['allow-public-key-retrieval'] === true,
  };
}

const TX_ID = /^[A-Za-z0-9._-]+:\d+-\d+$/;
export const CHOOSE_HINT = 'Use the number of the list (1 or 1,3) or the id shown with each transaction (binlog.000001:120-480)';

/** `1`, `1,3`, or ids. Numbers come first, in order; ids keep the order given. */
export function parseChoose(text: string | undefined): Array<number | string> | undefined {
  if (text === undefined) return undefined;
  const parts = text.split(',').map((p) => p.trim());
  const numbers = parts.filter((p) => /^\d+$/.test(p));
  const ids = parts.filter((p) => TX_ID.test(p));
  if (parts.some((p) => !/^\d+$/.test(p) && !TX_ID.test(p)) || numbers.some((p) => !/^\d{1,6}$/.test(p) || Number(p) < 1)) {
    throw new UsageError('--choose must be transaction numbers or ids', CHOOSE_HINT);
  }
  const sorted: Array<number | string> = [...new Set(numbers.map(Number))].sort((a, b) => a - b);
  return sorted.concat([...new Set(ids)]);
}
