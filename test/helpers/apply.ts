import { createHash } from 'node:crypto';
import { createUndoWithHooks, type UndoHooks } from '../../src/undo.js';
import type { AppliablePlan, Undo } from '../../src/index.js';
import type { ApplyHooks } from '../../src/apply/types.js';
import type { Env } from './sdk.js';
import { snapshotAll } from './plan.js';
import type { TableSnapshot } from './snapshot.js';
import mysql from 'mysql2/promise';

/** Runs `fn` with an Undo that has apply hooks (failure injection), and always closes it. */
export async function withHooks<T>(env: Env, apply: ApplyHooks, fn: (undo: Undo) => Promise<T>, more: Partial<UndoHooks> = {}, opts: { uri?: string; timeoutMs?: number } = {}): Promise<T> {
  const undo = createUndoWithHooks({ uri: opts.uri ?? env.dbUri, ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}) }, { apply, ...more });
  try {
    return await fn(undo);
  } finally {
    await undo.close();
  }
}

/** Edits the JSON of a plan file and fixes the checksum, like a person who edits the file by hand. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function editPlanFile(text: string, mutate: (plan: Record<string, any>) => void): string {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const file = JSON.parse(text) as { formatVersion: number; checksum: string; plan: Record<string, any> };
  mutate(file.plan);
  file.checksum = `sha256:${createHash('sha256').update(JSON.stringify(file.plan)).digest('hex')}`;
  return JSON.stringify(file);
}

export interface Scenario {
  undo: Undo;
  plan: AppliablePlan;
  before: Map<string, TableSnapshot>;
  since: Date;
}

/**
 * Two tables, `a` and `b`. One transaction damages both: `a` gets 3 updates, `b` an update, a delete and an insert.
 * `before` is the snapshot of the undamaged database. The plan undoes the damage and covers both tables.
 */
export async function scenario(env: Env, undo: Undo, extraDdl: string[] = []): Promise<Scenario> {
  const { admin, db } = env;
  await admin.query(`CREATE TABLE ${db}.a (id INT PRIMARY KEY, v INT, u VARCHAR(10) UNIQUE) ENGINE=InnoDB`);
  await admin.query(`CREATE TABLE ${db}.b (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
  for (const ddl of extraDdl) await admin.query(ddl.replaceAll('$db', db));
  await admin.query(`INSERT INTO ${db}.a VALUES (1,1,'p'),(2,2,'q'),(3,3,'r')`);
  await admin.query(`INSERT INTO ${db}.b VALUES (1,10),(2,20),(3,30)`);
  const before = await snapshotAll(env);
  const since = await env.cleanWindow();
  await admin.query('START TRANSACTION');
  await admin.query(`UPDATE ${db}.a SET v = v + 100, u = CONCAT(u, 'x')`);
  await admin.query(`UPDATE ${db}.b SET v = 99 WHERE id = 1`);
  await admin.query(`DELETE FROM ${db}.b WHERE id = 2`);
  await admin.query(`INSERT INTO ${db}.b VALUES (9, 90)`);
  await admin.query('COMMIT');
  const plan = await undo.plan(await undo.find({ table: 'a', since }));
  if (!plan.applicable) throw new Error(`scenario plan not applicable: ${JSON.stringify(plan.refusals)}`);
  return { undo, plan, before, since };
}

/** Waits until no InnoDB transaction of this thread is left. A killed connection is rolled back by the server some time later. */
export async function waitNoTrx(admin: mysql.Connection, threadId: number): Promise<void> {
  for (let i = 0; i < 100; i++) {
    const [rows] = await admin.query<mysql.RowDataPacket[]>('SELECT COUNT(*) AS n FROM information_schema.INNODB_TRX WHERE trx_mysql_thread_id = ?', [threadId]);
    if (Number(rows[0]?.n) === 0) return;
    await new Promise((r) => setTimeout(r, 100));
  }
  throw new Error('transaction still open');
}
