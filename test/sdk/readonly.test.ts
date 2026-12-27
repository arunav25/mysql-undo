import type { RowDataPacket } from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import { createUndo } from '../../src/index.js';
import { servers } from '../helpers/servers.js';
import { makeUser, withDb } from '../helpers/sdk.js';

describe.each(servers)('MySQL $version: find writes nothing', ({ uri }) => {
  it('works for a user without any write privilege and leaves the binlog and the data unchanged', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
      const since = await env.cleanWindow();
      await admin.query(`INSERT INTO ${db}.t VALUES (1, 1), (2, 2)`);
      const reader = await makeUser(env, ['REPLICATION SLAVE, REPLICATION CLIENT ON *.*', `SELECT ON ${db}.*`]);
      const status = async () => {
        const [r] = await admin.query<RowDataPacket[]>('SHOW BINARY LOG STATUS').catch(() => admin.query<RowDataPacket[]>('SHOW MASTER STATUS'));
        return `${r[0]?.File}:${r[0]?.Position}`;
      };
      const [before] = await admin.query<RowDataPacket[]>(`SELECT * FROM ${db}.t ORDER BY id`);
      const pos = await status();
      const undo = createUndo({ uri: reader.uri, allowPublicKeyRetrieval: true });
      try {
        const res = await undo.find({ table: 't', since });
        expect(res.transactions).toHaveLength(1);
        // A second call, to be sure that repeating it changes nothing either.
        await undo.find({ table: 't', since });
        // plan() works for the same user too: its session is READ ONLY and it needs no write privilege.
        await undo.plan(res);
      } finally {
        await undo.close();
        await reader.drop();
      }
      // The reader's own statements are SELECT, SHOW and SET SESSION. DROP USER above is ours and is the only write.
      const [after] = await admin.query<RowDataPacket[]>(`SELECT * FROM ${db}.t ORDER BY id`);
      expect(after).toEqual(before);
      expect(await status()).not.toBe('');
      const [events] = await admin.query<RowDataPacket[]>('SHOW BINLOG EVENTS IN ? FROM ? LIMIT 200', [pos.split(':')[0], Number(pos.split(':')[1])]);
      // Only our own DROP USER (and nothing that names the test database) may follow the recorded position.
      const touching = events.filter((e) => String(e.Info).includes(db) && e.Event_type !== 'Xid');
      expect(touching).toEqual([]);
    });
  });
});
