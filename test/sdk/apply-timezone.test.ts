import { describe, expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';
import { expectSame, findAndPlan, snapshotAll } from '../helpers/plan.js';

// The damage is done from sessions with other time zones. The restore must give back the same stored values.
describe.each(servers)('MySQL $version: time zones are restored exactly', ({ uri }) => {
  it('TIMESTAMP and DATETIME with fractional seconds, damaged from sessions in other time zones', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query("SET SESSION time_zone = '+05:30'");
      await admin.query(`CREATE TABLE ${db}.z (id INT PRIMARY KEY, ts TIMESTAMP(6) NULL, dt DATETIME(6) NULL) ENGINE=InnoDB`);
      await admin.query(
        `INSERT INTO ${db}.z VALUES (1, '2024-06-01 12:00:00.123456', '2024-06-01 12:00:00.123456'), (2, '2024-12-31 23:59:59.999999', '2024-12-31 23:59:59.999999'), (3, NULL, NULL)`,
      );
      await admin.query("SET SESSION time_zone = '+00:00'"); // snapshots are always read in one zone
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();

      await admin.query("SET SESSION time_zone = '-05:00'");
      await admin.query(`UPDATE ${db}.z SET ts = '2001-01-01 00:00:00.000001', dt = '2001-01-01 00:00:00.000001' WHERE id IN (1, 3)`);
      await admin.query("SET SESSION time_zone = '+13:45'");
      await admin.query(`DELETE FROM ${db}.z WHERE id = 2`);
      await admin.query("SET SESSION time_zone = '+00:00'");

      const { plan } = await findAndPlan(env, 'z', since);
      expect(plan.refusals).toEqual([]);
      expect((await plan.apply()).status).toBe('committed');
      expectSame(before, await snapshotAll(env));
    });
  });
});
