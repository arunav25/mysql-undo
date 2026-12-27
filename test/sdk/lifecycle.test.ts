import type { RowDataPacket } from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import { ClosedError } from '../../src/errors.js';
import { createUndo } from '../../src/index.js';
import { servers } from '../helpers/servers.js';
import { sleep, withDb, type Admin } from '../helpers/sdk.js';

const dumpThreads = async (admin: Admin) => {
  const [r] = await admin.query<RowDataPacket[]>("SELECT COUNT(*) AS n FROM information_schema.PROCESSLIST WHERE COMMAND LIKE 'Binlog Dump%'");
  return Number(r[0]?.n);
};

describe.each(servers)('MySQL $version: lifecycle', ({ uri }) => {
  it('close is idempotent and find after close is a typed error', async () => {
    await withDb(uri, async (env) => {
      const undo = env.undo();
      await undo.close();
      await undo.close();
      await expect(undo.find({ table: 't', since: '1m' })).rejects.toBeInstanceOf(ClosedError);
    });
  });

  it('close during find rejects it with ClosedError', async () => {
    await withDb(uri, async (env) => {
      await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
      const undo = createUndo({ uri: env.dbUri });
      const pending = undo.find({ table: 't', since: '1h' }).catch((e: unknown) => e);
      await sleep(30);
      await undo.close();
      expect(await pending).toBeInstanceOf(ClosedError);
    });
  });

  it('leaves no replica thread behind', async () => {
    await withDb(uri, async (env) => {
      await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
      const since = await env.cleanWindow();
      await env.admin.query(`INSERT INTO ${env.db}.t VALUES (1)`);
      const before = await dumpThreads(env.admin);
      const undo = env.undo();
      await undo.find({ table: 't', since });
      await undo.close();
      let after = await dumpThreads(env.admin);
      for (let i = 0; i < 30 && after > before; i++) {
        await sleep(100);
        after = await dumpThreads(env.admin);
      }
      expect(after).toBeLessThanOrEqual(before);
    });
  });

  it('times out with a typed error and cleans up', async () => {
    await withDb(uri, async (env) => {
      await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
      const undo = createUndo({ uri: env.dbUri, timeoutMs: 1 });
      const err = await undo.find({ table: 't', since: '1h' }).catch((e: unknown) => e);
      await undo.close();
      expect((err as Error).name).toBe('TimeoutError');
    });
  });
});
