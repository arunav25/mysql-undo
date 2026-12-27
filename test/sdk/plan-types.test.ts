import { describe, expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';
import { expectSame, findAndPlan, hostileSession, runSql, snapshotAll } from '../helpers/plan.js';

const COLUMNS = `
  id INT NOT NULL PRIMARY KEY,
  ti TINYINT, si SMALLINT UNSIGNED, big BIGINT, ubig BIGINT UNSIGNED,
  dec1 DECIMAL(65,30), dec2 DECIMAL(10,2), f FLOAT, d DOUBLE,
  b BIT(13), bin BINARY(4), vb VARBINARY(20), bl BLOB,
  txt TEXT CHARACTER SET utf8mb4, vc VARCHAR(50) CHARACTER SET utf8mb4, asc1 VARCHAR(10) CHARACTER SET ascii,
  ts TIMESTAMP(6) NULL, dt DATETIME(6) NULL, dd DATE NULL, tm TIME(3) NULL, yr YEAR NULL,
  en ENUM('a','b') NULL, st SET('x','y') NULL`;

const ROWS = [
  `(1, -128, 65535, -9223372036854775808, 18446744073709551615, 12345678901234567890123456789012345.123456789012345678901234567890, -99999999.99, 16777216, 1.7976931348623157e308, b'1111111111111', 0x00ff10ff, 0x0000, 0xfffe80, 'a\\\\''"\`;-- \\n\\0z', 'ünï 😀 \\0', 'a''b', '2038-01-19 03:14:07.999999', '9999-12-31 23:59:59.999999', '1000-01-01', '-838:59:59.000', 2155, 'b', 'x,y')`,
  `(2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
  `(3, 127, 0, 9223372036854775807, 0, -0.000000000000000000000000000001, 0.00, -0, 5e-324, b'0', 0x01020304, X'', X'', '', '', '', '2024-06-30 23:59:59.000001', '0000-00-00 00:00:00', '0000-00-00', '838:59:59.999', 1901, 'a', 'x')`,
  `(4, 1, 1, 1, 1, 1, 1, 1.5, 2.5, b'1', 0x41424344, 0x80, 0x80ff00, 'x', 'y', 'z', '2024-03-10 02:30:00', '2024-03-10 02:30:00', '2024-03-10', '02:30:00', 2024, 'a', 'y')`,
];

describe.each(servers)('MySQL $version: every supported column type restores exactly', ({ uri }) => {
  it('UPDATE, DELETE and INSERT', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query("SET SESSION sql_mode = 'NO_ENGINE_SUBSTITUTION'");
      await admin.query("SET SESSION time_zone = '+00:00'");
      await admin.query(`CREATE TABLE ${db}.t (${COLUMNS}) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES ${ROWS.join(',')}`);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();

      await admin.query('START TRANSACTION');
      await admin.query(
        `UPDATE ${db}.t SET ti = 5, si = 5, big = 5, ubig = 5, dec1 = 5.5, dec2 = 5.5, f = 5.5, d = 5.5, b = b'1', bin = 0x05, vb = 0x05, bl = 0x05,
           txt = 'new', vc = 'new', asc1 = 'new', ts = '2001-01-01 00:00:00', dt = '2001-01-01 00:00:00', dd = '2001-01-01', tm = '01:01:01', yr = 2001, en = 'a', st = 'x'
         WHERE id IN (1, 2, 3)`,
      );
      await admin.query(`DELETE FROM ${db}.t WHERE id = 4`);
      await admin.query(`INSERT INTO ${db}.t (id, big, txt) VALUES (9, 9, 'nine')`);
      await admin.query('COMMIT');

      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.refusals).toEqual([]);
      expect(plan.conflicts).toEqual([]);
      await runSql(env, plan.sql, hostileSession);
      expectSame(before, await snapshotAll(env));
    });
  });
});
