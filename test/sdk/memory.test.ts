import { describe, expect, it } from 'vitest';
import { MemoryLimitError } from '../../src/errors.js';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';

const MIB = 1_048_576;

describe.each(servers)('MySQL $version: memory limit', ({ uri }) => {
  it('throws a typed error for a transaction larger than the limit, with no partial result', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.big (id INT PRIMARY KEY, b LONGBLOB) ENGINE=InnoDB`);
      const since = await env.cleanWindow();
      await admin.query(`INSERT INTO ${db}.big VALUES (0, 'small')`);
      await admin.query('START TRANSACTION');
      await admin.query(`INSERT INTO ${db}.big VALUES (1, REPEAT('x', 700000)), (2, REPEAT('y', 700000))`);
      await admin.query('COMMIT');

      const err = await env.undo({ maxMemoryBytes: MIB }).find({ table: 'big', since }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MemoryLimitError);
      const e = err as MemoryLimitError;
      expect(e.limitBytes).toBe(MIB);
      expect(e.observedBytes).toBeGreaterThan(MIB);
      expect(e.position).toMatch(/^binlog\.\d+:\d+$/);
      expect(e.hint).toMatch(/narrower `since`/);
      expect(e.message).toMatch(/maxMemoryBytes/);

      // The same window with a larger limit works, and returns everything.
      const ok = await env.undo({ maxMemoryBytes: 64 * MIB }).find({ table: 'big', since });
      expect(ok.transactions).toHaveLength(2);
      expect((ok.transactions[1]?.changes[1]?.after?.b as Buffer).length).toBe(700000);
    });
  });

  it('drops transactions of other tables, so many small ones stay under the limit', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.keep (id INT PRIMARY KEY) ENGINE=InnoDB`);
      await admin.query(`CREATE TABLE ${db}.noise (id INT AUTO_INCREMENT PRIMARY KEY, pad VARCHAR(4000)) ENGINE=InnoDB`);
      const since = await env.cleanWindow();
      await admin.query(`INSERT INTO ${db}.keep VALUES (1)`);
      for (let i = 0; i < 400; i++) await admin.query(`INSERT INTO ${db}.noise (pad) VALUES (REPEAT('n', 2000))`);
      const res = await env.undo({ maxMemoryBytes: MIB }).find({ table: 'keep', since });
      expect(res.transactions).toHaveLength(1);
    });
  });
});
