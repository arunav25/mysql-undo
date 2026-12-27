import type { RowDataPacket } from 'mysql2/promise';
import mysql from 'mysql2/promise';
import { expect } from 'vitest';
import type { AppliablePlan, FindResult, Plan } from '../../src/index.js';
import type { Env } from './sdk.js';
import { diffSnapshots, snapshotTable, type TableSnapshot } from './snapshot.js';

export const hostileSession = [
  "SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES,ANSI_QUOTES,PIPES_AS_CONCAT,NO_ZERO_DATE'",
  "SET SESSION time_zone = '+05:00'",
  'SET NAMES latin1',
];

/** Runs text on its own connection through the MySQL protocol, stopping at the first error, like the mysql client. */
export async function runSql(env: Env, sql: string, session: string[] = []): Promise<void> {
  const c = await mysql.createConnection({ uri: env.dbUri, multipleStatements: true, charset: 'utf8mb4' });
  try {
    for (const s of session) await c.query(s);
    await c.query(sql);
  } finally {
    await c.end();
  }
}

export async function snapshotAll(env: Env): Promise<Map<string, TableSnapshot>> {
  const [tables] = await env.admin.query<RowDataPacket[]>('SELECT TABLE_NAME AS t FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? ORDER BY TABLE_NAME', [env.db]);
  const out = new Map<string, TableSnapshot>();
  for (const t of tables) out.set(String(t.t), await snapshotTable(env.admin, env.db, String(t.t)));
  return out;
}

export function expectSame(a: Map<string, TableSnapshot>, b: Map<string, TableSnapshot>): void {
  expect([...a.keys()]).toEqual([...b.keys()]);
  for (const [name, snap] of a) expect(diffSnapshots(snap, b.get(name) as TableSnapshot), `table ${name}`).toEqual([]);
}

export async function findAndPlan(env: Env, table: string, since: Date, pick?: (f: FindResult) => FindResult): Promise<{ plan: AppliablePlan; found: FindResult }> {
  const undo = env.undo();
  const found = await undo.find({ table, since });
  const plan = await undo.plan(pick ? pick(found) : found);
  return { plan, found };
}

/** Every line of a not-applicable plan is a comment or empty. */
export const allCommented = (sql: string): boolean => sql.split('\n').every((l) => l === '' || l.startsWith('-- '));
export const statementLines = (sql: string): string[] => sql.split('\n').filter((l) => l !== '' && !l.startsWith('-- '));

/** find(), then `later()` changes the database, then plan() of the earlier find result. */
export async function findThenPlan(env: Env, table: string, since: Date, later: () => Promise<void>): Promise<{ plan: Plan; found: FindResult }> {
  const undo = env.undo();
  const found = await undo.find({ table, since });
  await later();
  return { plan: await undo.plan(found), found };
}
