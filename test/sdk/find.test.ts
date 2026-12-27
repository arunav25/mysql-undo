import { describe, expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';

describe.each(servers)('MySQL $version: find', ({ uri }) => {
  it('groups single-row, multi-row, multi-table and mixed transactions', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.users (id INT PRIMARY KEY, name VARCHAR(20), n INT) ENGINE=InnoDB`);
      await admin.query(`CREATE TABLE ${db}.orders (id INT PRIMARY KEY, user_id INT) ENGINE=InnoDB`);
      const since = await env.cleanWindow();

      await admin.query(`INSERT INTO ${db}.users VALUES (1, 'a', 1)`); // single row
      await admin.query(`INSERT INTO ${db}.users VALUES (2, 'b', 2), (3, 'c', 3), (4, 'd', 4)`); // multi row
      await admin.query('START TRANSACTION'); // multi table
      await admin.query(`INSERT INTO ${db}.orders VALUES (10, 1)`);
      await admin.query(`UPDATE ${db}.users SET n = n + 10 WHERE id IN (1, 2)`);
      await admin.query('COMMIT');
      await admin.query('START TRANSACTION'); // mixed, key change
      await admin.query(`UPDATE ${db}.users SET id = 40 WHERE id = 4`);
      await admin.query(`DELETE FROM ${db}.users WHERE id = 3`);
      await admin.query(`INSERT INTO ${db}.orders VALUES (11, 2)`);
      await admin.query('COMMIT');
      await admin.query(`INSERT INTO ${db}.orders VALUES (12, 2)`); // other table only: absent

      const res = await env.undo().find({ table: 'users', since });
      expect(res.complete).toBe(true);
      expect(res.transactions).toHaveLength(4);
      const [t1, t2, t3, t4] = res.transactions;
      expect(t1?.counts).toEqual([{ schema: db, table: 'users', insert: 1, update: 0, delete: 0 }]);
      expect(t2?.counts).toEqual([{ schema: db, table: 'users', insert: 3, update: 0, delete: 0 }]);
      expect(t3?.counts).toEqual([
        { schema: db, table: 'orders', insert: 1, update: 0, delete: 0 },
        { schema: db, table: 'users', insert: 0, update: 2, delete: 0 },
      ]);
      expect(t4?.counts).toEqual([
        { schema: db, table: 'users', insert: 0, update: 1, delete: 1 },
        { schema: db, table: 'orders', insert: 1, update: 0, delete: 0 },
      ]);
      expect(t1?.changes[0]).toMatchObject({ op: 'insert', before: null, after: { id: 1, name: 'a', n: 1 } });
      expect(t3?.changes.map((c) => c.op)).toEqual(['insert', 'update', 'update']);
      expect(t3?.changes[1]).toMatchObject({ before: { id: 1, n: 1 }, after: { id: 1, n: 11 } });
      expect(t4?.changes[0]).toMatchObject({ op: 'update', before: { id: 4 }, after: { id: 40 } });
      expect(t4?.changes[1]).toMatchObject({ op: 'delete', before: { id: 3, name: 'c' }, after: null });
      expect(new Set(res.transactions.map((t) => t.id)).size).toBe(4);
      expect(res.transactions.every((t) => t.unproven.length === 0)).toBe(true);
    });
  });

  it('ignores another database and rolled-back changes, and does not tail', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
      const since = await env.cleanWindow();
      await admin.query(`INSERT INTO ${db}.t VALUES (1)`);
      await admin.query('START TRANSACTION');
      await admin.query(`INSERT INTO ${db}.t VALUES (2)`);
      await admin.query('ROLLBACK');
      await admin.query('START TRANSACTION');
      await admin.query(`INSERT INTO ${db}.t VALUES (3)`);
      await admin.query('SAVEPOINT s');
      await admin.query(`INSERT INTO ${db}.t VALUES (4)`);
      await admin.query('ROLLBACK TO SAVEPOINT s');
      await admin.query('COMMIT');

      let late: Promise<unknown> | undefined;
      const undo = (await import('../../src/undo.js')).createUndoWithHooks(
        { uri: env.dbUri },
        {
          onEndPosition: async () => {
            late = admin.query(`INSERT INTO ${db}.t VALUES (99)`);
            await late;
          },
        },
      );
      const started = Date.now();
      const res = await undo.find({ table: 't', since });
      await undo.close();
      expect(Date.now() - started).toBeLessThan(20_000);
      const ids = res.transactions.flatMap((t) => t.changes.map((c) => c.after?.id));
      expect(ids).toEqual([1, 3]);
    });
  });
});
