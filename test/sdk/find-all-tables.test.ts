import { describe, expect, it } from 'vitest';
import { createUndo } from '../../src/index.js';
import { ArgumentError, MemoryLimitError, StatementFormatError, UndecodableEventError } from '../../src/errors.js';
import { expectSame, snapshotAll } from '../helpers/plan.js';
import { connect, makeUser, withDb, withDatabase, type Env } from '../helpers/sdk.js';
import { servers } from '../helpers/servers.js';

const tablesOf = (r: { transactions: Array<{ counts: Array<{ table: string }> }> }) => r.transactions.map((t) => t.counts.map((c) => c.table).sort().join('+'));

async function writeWith(env: Env, sets: string[], sql: string[]): Promise<void> {
  const c = await connect(env.dbUri);
  try {
    for (const s of sets) await c.query(s);
    for (const q of sql) await c.query(q);
  } finally {
    await c.end();
  }
}

describe.each(servers)('MySQL $version: find without a table', ({ uri }) => {
  async function three(env: Env) {
    for (const t of ['a', 'b', 'c']) await env.admin.query(`CREATE TABLE ${env.db}.${t} (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
    await env.admin.query(`INSERT INTO ${env.db}.a VALUES (1, 1), (2, 2)`);
    await env.admin.query(`INSERT INTO ${env.db}.b VALUES (1, 1)`);
    await env.admin.query(`INSERT INTO ${env.db}.c VALUES (1, 1)`);
    return env.cleanWindow();
  }

  it('finds every table, a multi-table transaction once, and ignores other databases', async () => {
    await withDb(uri, async (env) => {
      const since = await three(env);
      await env.admin.query('START TRANSACTION');
      await env.admin.query(`UPDATE ${env.db}.a SET v = 10`);
      await env.admin.query(`DELETE FROM ${env.db}.b`);
      await env.admin.query('COMMIT');
      await env.admin.query(`UPDATE ${env.db}.c SET v = 5`);
      await withDb(uri, async (other) => {
        await other.admin.query(`CREATE TABLE ${other.db}.o (id INT PRIMARY KEY) ENGINE=InnoDB`);
        await other.admin.query(`INSERT INTO ${other.db}.o VALUES (1)`);
      });
      const res = await env.undo().find({ since });
      expect(tablesOf(res)).toEqual(['a+b', 'c']);
      expect(res.refusedTables).toEqual([]);
      expect(res.tables.map((t) => t.table).sort()).toEqual(['a', 'b', 'c']);
      // Oldest first.
      expect(res.transactions.map((t) => t.start.position)).toEqual([...res.transactions.map((t) => t.start.position)].sort((x, y) => x - y));
      // Single-table mode is unchanged: it has no refusedTables, and its transactions are the same ones.
      const one = await env.undo().find({ table: 'a', since });
      expect('refusedTables' in one).toBe(false);
      expect(one.transactions.map((t) => t.id)).toEqual(res.transactions.filter((t) => t.counts.some((c) => c.table === 'a')).map((t) => t.id));
    });
  });

  it('plan of a merged transaction restores both tables exactly', async () => {
    await withDb(uri, async (env) => {
      const since = await three(env);
      const before = await snapshotAll(env);
      await env.admin.query('START TRANSACTION');
      await env.admin.query(`UPDATE ${env.db}.a SET v = 10`);
      await env.admin.query(`DELETE FROM ${env.db}.b`);
      await env.admin.query('COMMIT');
      const undo = env.undo();
      const found = await undo.find({ since });
      const plan = await undo.plan({ ...found, transactions: found.transactions.filter((t) => t.counts.length === 2) });
      expect(plan.applicable).toBe(true);
      await plan.apply();
      expectSame(await snapshotAll(env), before);
    });
  });

  it('refuses a table with DDL in the window and a MyISAM table: reported, never skipped', async () => {
    await withDb(uri, async (env) => {
      await env.admin.query(`CREATE TABLE ${env.db}.ok (id INT PRIMARY KEY) ENGINE=InnoDB`);
      await env.admin.query(`CREATE TABLE ${env.db}.ddl (id INT PRIMARY KEY) ENGINE=InnoDB`);
      await env.admin.query(`CREATE TABLE ${env.db}.old (id INT PRIMARY KEY) ENGINE=MyISAM`);
      const since = await env.cleanWindow();
      await env.admin.query(`INSERT INTO ${env.db}.ok VALUES (1)`);
      await env.admin.query(`INSERT INTO ${env.db}.ddl VALUES (1)`);
      await env.admin.query(`ALTER TABLE ${env.db}.ddl ADD COLUMN w INT`);
      await env.admin.query(`INSERT INTO ${env.db}.old VALUES (1)`);
      const res = await env.undo().find({ since });
      expect(tablesOf(res)).toEqual(['ok']);
      const codes = Object.fromEntries((res.refusedTables ?? []).map((r) => [r.table, r.code]));
      expect(codes).toEqual({ ddl: 'SCHEMA_CHANGED', old: 'UNSUPPORTED_ENGINE' });
    });
  });

  it('statement-format DML names no table in the log, so the whole call refuses, also when only that table changed', async () => {
    await withDb(uri, async (env) => {
      await env.admin.query(`CREATE TABLE ${env.db}.stmt (id INT PRIMARY KEY) ENGINE=InnoDB`);
      const since = await env.cleanWindow();
      await writeWith(env, ["SET SESSION binlog_format = 'STATEMENT'"], [`INSERT INTO stmt VALUES (1)`]);
      await expect(env.undo().find({ since })).rejects.toBeInstanceOf(StatementFormatError);
    });
  });

  it('a transaction that touches a refused table is not offered, and the tables that share it are refused too', async () => {
    await withDb(uri, async (env) => {
      await env.admin.query(`CREATE TABLE ${env.db}.x (id INT PRIMARY KEY) ENGINE=InnoDB`);
      await env.admin.query(`CREATE TABLE ${env.db}.y (id INT PRIMARY KEY) ENGINE=InnoDB`);
      await env.admin.query(`CREATE TABLE ${env.db}.z (id INT PRIMARY KEY) ENGINE=InnoDB`);
      const since = await env.cleanWindow();
      await env.admin.query('START TRANSACTION');
      await env.admin.query(`INSERT INTO ${env.db}.x VALUES (1)`);
      await env.admin.query(`INSERT INTO ${env.db}.y VALUES (1)`);
      await env.admin.query('COMMIT');
      await env.admin.query(`INSERT INTO ${env.db}.z VALUES (1)`);
      await env.admin.query(`ALTER TABLE ${env.db}.y ADD COLUMN w INT`);
      const res = await env.undo().find({ since });
      expect(tablesOf(res)).toEqual(['z']);
      expect((res.refusedTables ?? []).map((r) => r.table).sort()).toEqual(['x', 'y']);
    });
  });

  it('a rolled-back mixed-engine transaction: its non-transactional table is refused, the others are listed', async () => {
    await withDb(uri, async (env) => {
      await env.admin.query(`CREATE TABLE ${env.db}.good (id INT PRIMARY KEY) ENGINE=InnoDB`);
      await env.admin.query(`CREATE TABLE ${env.db}.inno (id INT PRIMARY KEY) ENGINE=InnoDB`);
      await env.admin.query(`CREATE TABLE ${env.db}.myi (id INT PRIMARY KEY) ENGINE=MyISAM`);
      const since = await env.cleanWindow();
      await env.admin.query(`INSERT INTO ${env.db}.good VALUES (1)`);
      await env.admin.query('START TRANSACTION');
      await env.admin.query(`INSERT INTO ${env.db}.inno VALUES (1)`);
      await env.admin.query(`INSERT INTO ${env.db}.myi VALUES (1)`);
      await env.admin.query('ROLLBACK');
      const res = await env.undo().find({ since });
      expect(tablesOf(res)).toEqual(['good']);
      const refused = res.refusedTables ?? [];
      expect(refused.map((r) => r.table)).toEqual(['myi']);
    });
  });

  it('a table the user cannot see is refused, the visible one is listed', async () => {
    await withDb(uri, async (env) => {
      await env.admin.query(`CREATE TABLE ${env.db}.seen (id INT PRIMARY KEY) ENGINE=InnoDB`);
      await env.admin.query(`CREATE TABLE ${env.db}.hidden (id INT PRIMARY KEY) ENGINE=InnoDB`);
      const u = await makeUser(env, ['REPLICATION SLAVE, REPLICATION CLIENT ON *.*', `SELECT ON ${env.db}.seen`]);
      try {
        const since = await env.cleanWindow();
        await env.admin.query(`INSERT INTO ${env.db}.seen VALUES (1)`);
        await env.admin.query(`INSERT INTO ${env.db}.hidden VALUES (1)`);
        const undo = createUndo({ uri: u.uri, allowPublicKeyRetrieval: true });
        try {
          const res = await undo.find({ since });
          // Every table with events is listed or refused. The reader must see the columns of each table in the range, so
          // a table the user cannot see makes its neighbours in the range refuse too: safe, and reported.
          const refused = res.refusedTables ?? [];
          expect(refused.find((r) => r.table === 'hidden')?.code).toBe('TABLE_NOT_VISIBLE');
          const accounted = new Set([...tablesOf(res).flatMap((x) => x.split('+')), ...refused.map((r) => r.table)]);
          expect(accounted).toEqual(new Set(['seen', 'hidden']));
          expect(tablesOf(res)).not.toContain('hidden');
        } finally {
          await undo.close();
        }
      } finally {
        await u.drop();
      }
    });
  });

  it('compression anywhere in the range ends the call: nothing is listed', async () => {
    await withDb(uri, async (env) => {
      await env.admin.query(`CREATE TABLE ${env.db}.a (id INT PRIMARY KEY) ENGINE=InnoDB`);
      const since = await env.cleanWindow();
      await env.admin.query(`INSERT INTO ${env.db}.a VALUES (1)`);
      await withDb(uri, async (other) => {
        await other.admin.query(`CREATE TABLE ${other.db}.o (id INT PRIMARY KEY) ENGINE=InnoDB`);
        await writeWith(other, ['SET SESSION binlog_transaction_compression = ON'], [`INSERT INTO ${other.db}.o VALUES (1)`]);
      });
      const err = await env.undo().find({ since }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(UndecodableEventError);
      expect((err as UndecodableEventError).scope).toBe('range');
    });
  });

  it('too many tables, no schema, a bad maxTables, and the memory limit are errors, never a partial list', async () => {
    await withDb(uri, async (env) => {
      const since = await three(env);
      await env.admin.query(`UPDATE ${env.db}.a SET v = 0`);
      await env.admin.query(`UPDATE ${env.db}.b SET v = 0`);
      await env.admin.query(`UPDATE ${env.db}.c SET v = 0`);
      await expect(env.undo().find({ since, maxTables: 2 })).rejects.toBeInstanceOf(ArgumentError);
      await expect(env.undo().find({ since, maxTables: 0 })).rejects.toBeInstanceOf(ArgumentError);
      await expect(createUndo({ uri: withDatabase(uri, '') }).find({ since })).rejects.toThrow(/no table given/);
      await env.admin.query(`CREATE TABLE ${env.db}.big (id INT PRIMARY KEY, pad VARCHAR(200)) ENGINE=InnoDB`);
      const c = await connect(env.dbUri);
      try {
        await c.query('SET SESSION cte_max_recursion_depth = 100000');
        await c.query(`INSERT INTO big SELECT n, REPEAT('x', 150) FROM (WITH RECURSIVE s AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM s WHERE n < 20000) SELECT n FROM s) q`);
      } finally {
        await c.end();
      }
      await expect(env.undo({ maxMemoryBytes: 1_048_576 }).find({ since })).rejects.toBeInstanceOf(MemoryLimitError);
    });
  });

  it('triggers on a second table of a merged transaction show in sideEffects and warnings', async () => {
    await withDb(uri, async (env) => {
      await env.admin.query(`CREATE TABLE ${env.db}.p (id INT PRIMARY KEY) ENGINE=InnoDB`);
      await env.admin.query(`CREATE TABLE ${env.db}.q (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
      await env.admin.query(`CREATE TRIGGER ${env.db}.trg BEFORE UPDATE ON ${env.db}.q FOR EACH ROW SET NEW.v = NEW.v`);
      await env.admin.query(`INSERT INTO ${env.db}.q VALUES (1, 1)`);
      const since = await env.cleanWindow();
      await env.admin.query('START TRANSACTION');
      await env.admin.query(`INSERT INTO ${env.db}.p VALUES (1)`);
      await env.admin.query(`UPDATE ${env.db}.q SET v = 2`);
      await env.admin.query('COMMIT');
      const res = await env.undo().find({ since });
      const t = res.transactions.find((x) => x.counts.length === 2);
      expect(t?.sideEffects.triggers.length).toBeGreaterThan(0);
      expect(res.warnings.join('\n')).toContain('triggers');
    });
  });

  it('nothing changed: an empty list, no refusals', async () => {
    await withDb(uri, async (env) => {
      await env.admin.query(`CREATE TABLE ${env.db}.a (id INT PRIMARY KEY) ENGINE=InnoDB`);
      const since = await env.cleanWindow();
      const res = await env.undo().find({ since });
      expect(res.transactions).toEqual([]);
      expect(res.refusedTables).toEqual([]);
    });
  });
});
