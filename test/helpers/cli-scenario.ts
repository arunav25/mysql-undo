import { expect } from 'vitest';
import type { Env } from './sdk.js';
import { runCli, type CliResult } from './cli.js';
import { sleep } from './sdk.js';

/** A table with the value types the CLI must show and restore exactly. */
export async function wideTable(env: Env, name = 't'): Promise<void> {
  const { admin, db } = env;
  await admin.query(
    `CREATE TABLE ${db}.${name} (
       id BIGINT PRIMARY KEY, name VARCHAR(40) CHARACTER SET utf8mb4, price DECIMAL(12,2), flags BIT(8), data BLOB,
       doc JSON, st ENUM('new','active','it''s, (odd)') NOT NULL, tags SET('a','b','c d') NOT NULL, at DATETIME(6), n INT
     ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
  );
  await admin.query(
    `INSERT INTO ${db}.${name} VALUES
       (9007199254740993, 'ann', 1234567890.12, b'10100101', X'00ff10', '{"a": [1, 2]}', 'active', 'a,b', '2026-01-02 03:04:05.123456', 1),
       (2, 'bob é 😀', -0.50, b'1', NULL, NULL, 'it''s, (odd)', 'c d', NULL, NULL),
       (3, 'cy', 0.00, b'0', X'', '[]', 'new', '', '2000-01-01 00:00:00.000000', -7)`,
  );
}

export const cliEnv = (env: Env, extra: Record<string, string> = {}): Record<string, string> => ({ DATABASE_URL: env.dbUri, ...extra });

/** The number of the transaction that holds `op` for `table`, from `--json` list output. Fails the test when there is none. */
export function numberOf(doc: Record<string, any>, op: 'insert' | 'update' | 'delete', table = 't'): number { // eslint-disable-line @typescript-eslint/no-explicit-any
  const hit = (doc.result.transactions as Array<{ number: number; counts: Array<Record<string, any>> }>).find((t) => t.counts.some((c) => c.table === table && c[op] > 0)); // eslint-disable-line @typescript-eslint/no-explicit-any
  expect(hit, `a transaction with ${op} on ${table}`).toBeDefined();
  return (hit as { number: number }).number;
}

export const list = (env: Env, args: string[], cwd: string, extra: Record<string, string> = {}): Promise<CliResult> =>
  runCli(args, { cwd, env: cliEnv(env, extra) });

/** Table `s` with one row, damaged by an UPDATE. Returns the number of the damaging transaction in the list. */
export async function damagedS(env: Env, cwd: string): Promise<number> {
  const { admin, db } = env;
  await admin.query(`CREATE TABLE ${db}.s (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
  await admin.query(`INSERT INTO ${db}.s VALUES (1, 1), (2, 2)`);
  await fresh(env);
  await admin.query(`UPDATE ${db}.s SET v = v + 10`);
  const doc = JSON.parse((await list(env, ['--last', await last(env), '--table', 's', '--json'], cwd)).out) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  return numberOf(doc, 'update', 's');
}

const windows = new WeakMap<Env, Date>();

/**
 * Starts a clean window: a new binlog file, and a pause so that the CLI can be told to look back to just after it.
 * Binlog files of other tests can hold events that make every read of their range refuse (compression), so a test must never look
 * further back than its own file.
 */
export async function fresh(env: Env): Promise<Date> {
  const since = await env.cleanWindow();
  // The CLI starts some time after last() computes its value, and a loaded machine can make that start slow. The window then
  // begins later than computed, so the pause is the slack that keeps the test's own statement inside it.
  await sleep(3000);
  windows.set(env, since);
  return since;
}

/** The `--last` value that reaches back to the last fresh() and no further. */
export async function last(env: Env): Promise<string> {
  const since = windows.get(env);
  if (!since) throw new Error('call fresh(env) before last(env)');
  // The CLI widens the window by one second, so one second less than the time since the flush stays inside this file.
  const seconds = Math.floor(((await env.serverNowMs()) - since.getTime()) / 1000) - 1;
  return `${Math.max(1, seconds)}s`;
}
