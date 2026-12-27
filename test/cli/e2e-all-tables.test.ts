import { describe, expect, it } from 'vitest';
import { cliEnv, list, fresh, last } from '../helpers/cli-scenario.js';
import { jsonOf, runCli, tempDir } from '../helpers/cli.js';
import { withDb, withDatabase, connect } from '../helpers/sdk.js';
import { servers } from '../helpers/servers.js';

type Tx = { number: number; counts: Array<{ table: string; insert: number; update: number; delete: number }> };

describe.each(servers)('MySQL $version: list without --table', ({ uri }) => {
  it('lists every table once, a multi-table transaction once, tolerates other databases, and --table filters', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const { admin, db } = env;
        for (const t of ['a', 'b', 'c']) await admin.query(`CREATE TABLE ${db}.${t} (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
        await admin.query(`INSERT INTO ${db}.a VALUES (1, 1), (2, 2)`);
        await admin.query(`INSERT INTO ${db}.b VALUES (1, 1)`);
        await fresh(env);
        await admin.query('START TRANSACTION');
        await admin.query(`UPDATE ${db}.a SET v = 10`);
        await admin.query(`DELETE FROM ${db}.b`);
        await admin.query('COMMIT');
        await admin.query(`INSERT INTO ${db}.c VALUES (1, 1)`);
        // Another database writes at the same time. It must not show up.
        await withDb(uri, async (other) => {
          await other.admin.query(`CREATE TABLE ${other.db}.o (id INT PRIMARY KEY) ENGINE=InnoDB`);
          await other.admin.query(`INSERT INTO ${other.db}.o VALUES (1)`);
        });

        const doc = jsonOf(await list(env, ['--last', await last(env), '--json'], tmp.dir));
        expect(doc.exitCode).toBe(0);
        const txs = doc.result.transactions as Tx[];
        const multi = txs.filter((t) => t.counts.length === 2 && t.counts.some((c) => c.table === 'a' && c.update === 2) && t.counts.some((c) => c.table === 'b' && c.delete === 1));
        expect(multi).toHaveLength(1);
        expect(txs.some((t) => t.counts.some((c) => c.table === 'c' && c.insert === 1))).toBe(true);
        expect(JSON.stringify(doc)).not.toContain('"table": "o"');
        expect(doc.result.refusedTables).toEqual([]);

        const onlyA = jsonOf(await list(env, ['--last', await last(env), '--table', 'a', '--json'], tmp.dir));
        const tables = new Set((onlyA.result.transactions as Tx[]).flatMap((t) => t.counts.map((c) => c.table)));
        expect(tables.has('c')).toBe(false);
        expect(tables.has('a')).toBe(true);
        expect(onlyA.result.refusedTables).toEqual([]);
      });
    } finally {
      tmp.done();
    }
  });

  it('a table that cannot be proven safe is listed as refused, never skipped, and its transactions cannot be chosen', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const { admin, db } = env;
        await admin.query(`CREATE TABLE ${db}.ok (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
        await admin.query(`CREATE TABLE ${db}.old (id INT PRIMARY KEY, v INT) ENGINE=MyISAM`);
        await admin.query(`CREATE TABLE ${db}.x (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
        await admin.query(`CREATE TABLE ${db}.y (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
        await fresh(env);
        await admin.query(`INSERT INTO ${db}.ok VALUES (1, 1)`);
        await admin.query(`INSERT INTO ${db}.old VALUES (1, 1)`);
        await admin.query('START TRANSACTION');
        await admin.query(`INSERT INTO ${db}.x VALUES (1, 1)`);
        await admin.query(`INSERT INTO ${db}.y VALUES (1, 1)`);
        await admin.query('COMMIT');
        await admin.query(`ALTER TABLE ${db}.y ADD COLUMN w INT`); // DDL inside the window

        const r = await list(env, ['--last', await last(env), '--json'], tmp.dir);
        const doc = jsonOf(r);
        expect(doc.exitCode).toBe(0);
        const refused = doc.result.refusedTables as Array<{ table: string; code: string }>;
        expect(refused.map((x) => x.table).sort()).toEqual(['old', 'x', 'y']);
        expect(refused.find((x) => x.table === 'old')?.code).toBe('UNSUPPORTED_ENGINE');
        expect(refused.find((x) => x.table === 'y')?.code).toBe('SCHEMA_CHANGED');
        // x shares a transaction with y, so x is refused too: the transaction is never offered.
        expect(refused.find((x) => x.table === 'x')?.code).toBe('SCHEMA_CHANGED');
        const txs = doc.result.transactions as Tx[];
        expect(txs.every((t) => t.counts.every((c) => c.table === 'ok'))).toBe(true);

        const text = await list(env, ['--last', await last(env)], tmp.dir);
        expect(text.out).toContain('REFUSED');
        expect(text.out).toContain(`${db}.old`);

        // The transaction of the refused tables has no number to choose. Asking for one is a usage error and writes nothing.
        const bad = await list(env, ['--last', await last(env), '--choose', '2', '--out-dir', tmp.dir], tmp.dir);
        expect(bad.code).toBe(3);
        expect(bad.err).toContain('is not available');
        const none = await list(env, ['--last', await last(env), '--choose', '1', '--out-dir', tmp.dir], tmp.dir);
        expect(none.code).toBe(0);
      });
    } finally {
      tmp.done();
    }
  });

  it('every table refused exits 2; no events exits 1; no database in the URL exits 3', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const { admin, db } = env;
        await admin.query(`CREATE TABLE ${db}.old (id INT PRIMARY KEY) ENGINE=MyISAM`);
        await fresh(env);
        const empty = await list(env, ['--last', await last(env)], tmp.dir);
        expect(empty.code).toBe(1);
        await admin.query(`INSERT INTO ${db}.old VALUES (1)`);
        const all = await list(env, ['--last', await last(env), '--json'], tmp.dir);
        expect(all.code).toBe(2);
        expect(jsonOf(all)).toMatchObject({ ok: false, exitCode: 2, error: { code: 'ALL_TABLES_REFUSED' } });
        const noDb = await runCli(['--last', '10m', '--json'], { cwd: tmp.dir, env: { DATABASE_URL: uri } });
        expect(noDb.code).toBe(3);
        expect(jsonOf(noDb).error.code).toBe('ARGUMENT');
      });
    } finally {
      tmp.done();
    }
  });

  it('a limit on memory exits 2 and lists nothing, instead of a partial list', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const { admin, db } = env;
        await admin.query(`CREATE TABLE ${db}.big (id INT PRIMARY KEY, pad VARCHAR(200)) ENGINE=InnoDB`);
        await fresh(env);
        const c = await connect(env.dbUri);
        try {
          await c.query('SET SESSION cte_max_recursion_depth = 100000');
          await c.query(`INSERT INTO big SELECT n, REPEAT('x', 150) FROM (WITH RECURSIVE s AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM s WHERE n < 20000) SELECT n FROM s) q`);
        } finally {
          await c.end();
        }
        const r = await runCli(['--last', await last(env), '--max-memory-mb', '1', '--json'], { cwd: tmp.dir, env: cliEnv(env) });
        expect(r.code).toBe(2);
        const doc = jsonOf(r);
        expect(doc.error.code).toBe('MEMORY_LIMIT');
        expect(doc.result).toBeUndefined();
      });
    } finally {
      tmp.done();
    }
  });

  it('uses the schema in --table schema.name when the URL has none', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
        await fresh(env);
        await env.admin.query(`INSERT INTO ${env.db}.t VALUES (1)`);
        const r = await runCli(['--last', await last(env), '--table', `${env.db}.t`, '--json'], { cwd: tmp.dir, env: { DATABASE_URL: withDatabase(uri, '') } });
        expect(r.code, r.err).toBe(0);
      });
    } finally {
      tmp.done();
    }
  });
});
