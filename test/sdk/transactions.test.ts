import { describe, expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { connect, withDb } from '../helpers/sdk.js';

describe.each(servers)('MySQL $version: open transactions', ({ uri }) => {
  it('does not return a transaction that is still open, and finds it after commit', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
      const since = await env.cleanWindow();
      const other = await connect(uri);
      try {
        await other.query('START TRANSACTION');
        await other.query(`INSERT INTO ${db}.t VALUES (1)`);
        await admin.query(`INSERT INTO ${db}.t VALUES (2)`);
        const open = await env.undo().find({ table: 't', since });
        expect(open.transactions.flatMap((t) => t.changes.map((c) => c.after?.id))).toEqual([2]);
        await other.query('COMMIT');
        const done = await env.undo().find({ table: 't', since });
        expect(done.transactions.flatMap((t) => t.changes.map((c) => c.after?.id)).sort()).toEqual([1, 2]);
      } finally {
        await other.end();
      }
    });
  });
});
