import mysql from 'mysql2/promise';
import { inspect } from 'node:util';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ArgumentError, ClosedError, createUndo, MemoryLimitError, serializePlan } from '../../src/index.js';
import { servers } from '../helpers/servers.js';
import { makeUser, withDb, withUser } from '../helpers/sdk.js';
import { allCommented, expectSame, findAndPlan, runSql, snapshotAll } from '../helpers/plan.js';

afterEach(() => vi.restoreAllMocks());

describe.each(servers)('MySQL $version: plan', ({ uri }) => {
  it('previews and refuses columns that are not proven exact, and running the text changes nothing', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, j JSON, s SET('x','y'), g POINT, n INT) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1, CAST(1.5 AS JSON), 'x', ST_GeomFromText('POINT(1 2)'), 1), (2, NULL, '', NULL, 2)`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET j = '[1,2]', s = 'y', g = ST_GeomFromText('POINT(3 4)'), n = 5`);
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.applicable).toBe(false);
      const refusal = plan.refusals.find((r) => r.code === 'unproven-column');
      expect(refusal?.columns?.sort()).toEqual(['g', 'j']);
      expect(allCommented(plan.sql)).toBe(true);
      expect(plan.sql).toContain('/* unproven */');
      const snap = await snapshotAll(env);
      await runSql(env, plan.sql);
      expectSame(snap, await snapshotAll(env));
    });
  });

  it('warns about triggers and cascading foreign keys', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.p (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
      await admin.query(`CREATE TABLE ${db}.c (id INT PRIMARY KEY, pid INT, CONSTRAINT fk_c FOREIGN KEY (pid) REFERENCES p (id) ON DELETE CASCADE) ENGINE=InnoDB`);
      await admin.query(`CREATE TRIGGER ${db}.trg_p BEFORE UPDATE ON ${db}.p FOR EACH ROW SET NEW.v = NEW.v`);
      await admin.query(`INSERT INTO ${db}.p VALUES (1,1)`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.p SET v = 2`);
      const { plan } = await findAndPlan(env, 'p', since);
      const w = plan.warnings.filter((x) => x.code === 'trigger' || x.code === 'cascading-fk');
      expect(w).toMatchObject([
        { code: 'trigger', schema: db, table: 'p', names: ['trg_p'] },
        { code: 'cascading-fk', schema: db, table: 'p', names: ['fk_c'] },
      ]);
      expect(plan.applicable).toBe(true);
    });
  });

  it('a refused table comments out the statements of every table', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.a (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
      await admin.query(`CREATE TABLE ${db}.k (v INT) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.a VALUES (1,1)`);
      await admin.query(`INSERT INTO ${db}.k VALUES (1)`);
      const since = await env.cleanWindow();
      await admin.query('START TRANSACTION');
      await admin.query(`UPDATE ${db}.a SET v = 2`);
      await admin.query(`UPDATE ${db}.k SET v = 2`);
      await admin.query('COMMIT');
      const { plan } = await findAndPlan(env, 'a', since);
      expect(plan.refusals.map((r) => [r.code, r.table])).toEqual([['no-usable-key', 'k']]);
      expect(plan.operations.map((o) => o.table).sort()).toEqual(['a', 'k']);
      expect(allCommented(plan.sql)).toBe(true);
    });
  });

  it('sends only SET, START TRANSACTION READ ONLY, SELECT, SHOW and ROLLBACK, and changes nothing', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,1),(2,2)`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET v = 9`);
      const undo = env.undo();
      const found = await undo.find({ table: 't', since });
      const sent: string[] = [];
      const original = mysql.createConnection.bind(mysql);
      vi.spyOn(mysql, 'createConnection').mockImplementation(async (...args: Parameters<typeof mysql.createConnection>) => {
        const c = await original(...args);
        const q = c.query.bind(c) as (...a: unknown[]) => unknown;
        (c as unknown as { query: unknown }).query = (...a: unknown[]) => {
          sent.push(typeof a[0] === 'string' ? a[0] : String((a[0] as { sql: string }).sql));
          return q(...a);
        };
        return c;
      });
      const snap = await snapshotAll(env);
      const plan = await undo.plan(found);
      vi.restoreAllMocks();
      expect(plan.applicable).toBe(true);
      expect(sent.length).toBeGreaterThan(5);
      for (const s of sent) expect(s).toMatch(/^(SET SESSION |START TRANSACTION READ ONLY, WITH CONSISTENT SNAPSHOT$|SELECT |SHOW |ROLLBACK$)/);
      expectSame(snap, await snapshotAll(env));
    });
  });

  it('works for a user with only SELECT, REPLICATION SLAVE and REPLICATION CLIENT, and leaks no credentials', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,1)`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET v = 9`);
      const u = await makeUser(env, ['REPLICATION SLAVE, REPLICATION CLIENT ON *.*', `SELECT ON \`${db}\`.*`]);
      try {
        const undo = createUndo({ uri: u.uri, allowPublicKeyRetrieval: true });
        const plan = await undo.plan(await undo.find({ table: 't', since }));
        await undo.close();
        expect(plan.applicable).toBe(true);
        const texts = [JSON.stringify(plan), inspect(plan, { depth: 9 }), serializePlan(plan), plan.sql];
        for (const t of texts) {
          expect(t).not.toContain(u.password);
          expect(t).not.toContain(encodeURIComponent(u.password));
          expect(t).not.toContain(u.user);
          expect(t).not.toContain('mysql://');
        }
        const bad = createUndo({ uri: withUser(env.dbUri, u.user, "wrong:pass/word#9"), allowPublicKeyRetrieval: true });
        const found = await env.undo().find({ table: 't', since });
        const err = (await bad.plan(found).catch((e: unknown) => e)) as Error;
        await bad.close();
        expect(err.message).not.toContain('wrong:pass/word#9');
        expect(String(inspect(err))).not.toContain('wrong%3Apass');
      } finally {
        await u.drop();
      }
    });
  });

  it('is typed on bad input and on a closed Undo', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,1)`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET v = 9`);
      const undo = env.undo();
      const found = await undo.find({ table: 't', since });
      await expect(undo.plan({ ...found, transactions: [] })).rejects.toBeInstanceOf(ArgumentError);
      await expect(undo.plan(null as never)).rejects.toBeInstanceOf(ArgumentError);
      await expect(undo.plan({ ...found, tables: [] })).rejects.toBeInstanceOf(ArgumentError);
      // A result without fingerprints (built by hand, or from an older version) is refused, not guessed at.
      const old = structuredClone(found);
      for (const t of old.tables) delete (t as { fingerprint?: string }).fingerprint;
      expect((await undo.plan(old)).refusals.map((r) => r.code)).toEqual(['unsupported-input']);
      // JSON turns Buffers into objects: refused.
      const viaJson = JSON.parse(JSON.stringify(found)) as typeof found;
      viaJson.transactions[0]!.changes[0]!.before!.v = 'not a number';
      expect((await undo.plan(viaJson)).refusals.map((r) => r.code)).toEqual(['unsupported-value']);
      await undo.close();
      await expect(undo.plan(found)).rejects.toBeInstanceOf(ClosedError);
    });
  });

  it('throws MemoryLimitError and never returns a cut plan', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, b LONGBLOB) ENGINE=InnoDB`);
      for (let i = 0; i < 12; i++) await admin.query(`INSERT INTO ${db}.t VALUES (?, ?)`, [i, Buffer.alloc(100_000, i)]);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET b = ''`);
      const found = await env.undo().find({ table: 't', since });
      const small = env.undo({ maxMemoryBytes: 1_048_576 });
      const err = await small.plan(found).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MemoryLimitError);
      expect((err as MemoryLimitError).hint).not.toMatch(/since/);
    });
  });

  it('times out with a typed error', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,1)`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET v = 9`);
      const found = await env.undo().find({ table: 't', since });
      const err = (await env.undo({ timeoutMs: 1 }).plan(found).catch((e: unknown) => e)) as Error;
      expect(err.name).toBe('TimeoutError');
      expect(err.message).toMatch(/^plan\(\)/);
    });
  });

  it('survives a file round trip with every value kind', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id BIGINT PRIMARY KEY, d DOUBLE, b BLOB, s TEXT CHARACTER SET utf8mb4) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (9223372036854775807, -0e0, 0x80ff00, 'a\\0b')`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET d = 1`);
      const { plan } = await findAndPlan(env, 't', since);
      const { parsePlan } = await import('../../src/index.js');
      const back = parsePlan(serializePlan(plan));
      expect(back.operations).toEqual(plan.operations);
      expect(Object.is(back.operations[0]?.target?.d, -0)).toBe(true);
      expect(back.operations[0]?.target?.b).toEqual(Buffer.from([0x80, 0xff, 0]));
      expect(back.sql).toBe(plan.sql);
      expect(back.formatVersion).toBe(3);
    });
  });
});
