import { describe, expect, it } from 'vitest';
import { createUndoWithHooks } from '../../src/undo.js';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';
import { allCommented, findThenPlan, statementLines } from '../helpers/plan.js';

const CREATE = (db: string) => `CREATE TABLE ${db}.t (id INT PRIMARY KEY, name VARCHAR(20), v INT) ENGINE=InnoDB`;

describe.each(servers)('MySQL $version: schema changes after the event', ({ uri }) => {
  const cases: Array<[string, (db: string) => string[]]> = [
    ['ADD COLUMN', (db) => [`ALTER TABLE ${db}.t ADD COLUMN extra INT`]],
    ['ADD COLUMN in the middle', (db) => [`ALTER TABLE ${db}.t ADD COLUMN extra INT AFTER id`]],
    ['DROP COLUMN', (db) => [`ALTER TABLE ${db}.t DROP COLUMN v`]],
    ['MODIFY COLUMN', (db) => [`ALTER TABLE ${db}.t MODIFY COLUMN v BIGINT`]],
    ['RENAME COLUMN', (db) => [`ALTER TABLE ${db}.t RENAME COLUMN name TO label`]],
    ['drop and recreate an identical table', (db) => [`DROP TABLE ${db}.t`, CREATE(db)]],
    ['ADD INDEX (harmless, refused on purpose)', (db) => [`ALTER TABLE ${db}.t ADD INDEX iv (v)`]],
    ['rebuild with ALTER ... ENGINE=InnoDB', (db) => [`ALTER TABLE ${db}.t ENGINE=InnoDB`]],
  ];

  it.each(cases)('%s gives a refusal and no statement', async (_name, ddl) => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(CREATE(db));
      await admin.query(`INSERT INTO ${db}.t VALUES (1,'a',1)`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET v = 2 WHERE id = 1`);
      const { plan } = await findThenPlan(env, 't', since, async () => {
        for (const q of ddl(db)) await admin.query(q);
      });
      expect(plan.applicable).toBe(false);
      expect(plan.refusals.map((r) => r.code)).toContain('schema-changed');
      expect(plan.refusals[0]).toMatchObject({ schema: db, table: 't' });
      expect(allCommented(plan.sql)).toBe(true);
      expect(plan.sql).not.toMatch(/UPDATE|INSERT|DELETE/);
    });
  });

  it('refuses when the binlog scan finds DDL, whatever the fingerprint says', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(CREATE(db));
      await admin.query(`INSERT INTO ${db}.t VALUES (1,'a',1)`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET v = 2 WHERE id = 1`);
      const undo = createUndoWithHooks({ uri: env.dbUri }, { planScan: async () => ({ kind: 'ddl', at: ['x.000001:1'] }) });
      const plan = await undo.plan(await undo.find({ table: 't', since }));
      await undo.close();
      expect(plan.refusals.map((r) => r.code)).toEqual(['schema-changed']);
      expect(statementLines(plan.sql)).toEqual([]);
    });
  });

  it('refuses with schema-unproven when the range cannot be scanned', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(CREATE(db));
      await admin.query(`INSERT INTO ${db}.t VALUES (1,'a',1)`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET v = 2 WHERE id = 1`);
      const undo = createUndoWithHooks({ uri: env.dbUri }, { planScan: async () => ({ kind: 'unproven', reason: 'binary log x was purged' }) });
      const plan = await undo.plan(await undo.find({ table: 't', since }));
      await undo.close();
      expect(plan.refusals).toMatchObject([{ code: 'schema-unproven', schema: db, table: 't' }]);
      expect(plan.applicable).toBe(false);
      expect(statementLines(plan.sql)).toEqual([]);
    });
  });

  it('proves the table unchanged across a log rotation', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(CREATE(db));
      await admin.query(`INSERT INTO ${db}.t VALUES (1,'a',1)`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET v = 2 WHERE id = 1`);
      const { plan } = await findThenPlan(env, 't', since, async () => {
        await admin.query('FLUSH BINARY LOGS');
        await admin.query(`CREATE TABLE ${db}.other (id INT PRIMARY KEY) ENGINE=InnoDB`); // CREATE of another table is not DDL on t
        await admin.query('FLUSH BINARY LOGS');
      });
      expect(plan.refusals).toEqual([]);
      expect(plan.applicable).toBe(true);
    });
  });

  it('finds DDL in a rotated log file', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(CREATE(db));
      await admin.query(`INSERT INTO ${db}.t VALUES (1,'a',1)`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET v = 2 WHERE id = 1`);
      const { plan } = await findThenPlan(env, 't', since, async () => {
        await admin.query('FLUSH BINARY LOGS');
        await admin.query(`ALTER TABLE ${db}.t ADD INDEX iv (v)`);
        await admin.query('FLUSH BINARY LOGS');
      });
      expect(plan.refusals.map((r) => r.code)).toContain('schema-changed');
    });
  });
});
