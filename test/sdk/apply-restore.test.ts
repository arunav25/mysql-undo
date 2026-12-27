import { describe, expect, it } from 'vitest';
import { ApplyRefusedError, parsePlan, serializePlan } from '../../src/index.js';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';
import { expectSame, findAndPlan, snapshotAll } from '../helpers/plan.js';

const COLUMNS = `
  id INT NOT NULL PRIMARY KEY,
  ti TINYINT, si SMALLINT UNSIGNED, big BIGINT, ubig BIGINT UNSIGNED,
  dec1 DECIMAL(65,30), dec2 DECIMAL(10,2), f FLOAT, d DOUBLE,
  b BIT(13), bin BINARY(4), vb VARBINARY(20), bl BLOB,
  txt TEXT CHARACTER SET utf8mb4, vc VARCHAR(50) CHARACTER SET utf8mb4, asc1 VARCHAR(10) CHARACTER SET ascii,
  ts TIMESTAMP(6) NULL, dt DATETIME(6) NULL, dd DATE NULL, tm TIME(3) NULL, yr YEAR NULL,
  en ENUM('a','b') NULL, st SET('x','y') NULL,
  g INT GENERATED ALWAYS AS (ti + 1) VIRTUAL`;

const ROWS = [
  `(1, -128, 65535, -9223372036854775808, 18446744073709551615, 12345678901234567890123456789012345.123456789012345678901234567890, -99999999.99, 16777216, 1.7976931348623157e308, b'1111111111111', 0x00ff10ff, 0x0000, 0xfffe80, 'a\\\\''"\`;-- \\n\\0z', 'ünï 😀 \\0', 'a''b', '2038-01-19 03:14:07.999999', '9999-12-31 23:59:59.999999', '1000-01-01', '-838:59:59.000', 2155, 'b', 'x,y')`,
  `(2, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, '', NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
  `(3, 127, 0, 9223372036854775807, 0, -0.000000000000000000000000000001, 0.00, -0, 5e-324, b'0', 0x01020304, X'', X'', '', '', '', '2024-06-30 23:59:59.000001', '0000-00-00 00:00:00', '0000-00-00', '838:59:59.999', 1901, 'a', 'x')`,
  `(4, 1, 1, 1, 1, 1, 1, 1.5, 2.5, b'1', 0x41424344, 0x80, 0x80ff00, 'x', 'y', 'z', '2024-03-10 02:30:00', '2024-03-10 02:30:00', '2024-03-10', '02:30:00', 2024, 'a', 'y')`,
];

describe.each(servers)('MySQL $version: apply restores the snapshot', ({ uri }) => {
  it('key test: every supported column type, UPDATE + DELETE + INSERT in one plan', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query("SET SESSION sql_mode = 'NO_ENGINE_SUBSTITUTION'");
      await admin.query("SET SESSION time_zone = '+00:00'");
      await admin.query(`CREATE TABLE ${db}.t (${COLUMNS}) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t (id,ti,si,big,ubig,dec1,dec2,f,d,b,bin,vb,bl,txt,vc,asc1,ts,dt,dd,tm,yr,en,st) VALUES ${ROWS.join(',')}`);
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
      const res = await plan.apply();
      expect(res.status).toBe('committed');
      expect(res.rows).toEqual({ insert: 1, update: 3, delete: 1 });
      expectSame(before, await snapshotAll(env));
    });
  });

  it('key test: multi-table, multi-transaction, key change and net effects', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.users (id INT PRIMARY KEY, name VARCHAR(20) UNIQUE, n INT) ENGINE=InnoDB`);
      await admin.query(`CREATE TABLE ${db}.orders (id INT PRIMARY KEY, user_id INT, FOREIGN KEY (user_id) REFERENCES ${db}.users (id)) ENGINE=InnoDB`);
      await admin.query(`CREATE TABLE ${db}.c (a INT, b VARCHAR(5), v INT, PRIMARY KEY (b, a)) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.users VALUES (1,'a',1),(2,'b',2),(3,'c',3),(4,'d',4)`);
      await admin.query(`INSERT INTO ${db}.orders VALUES (1,1),(2,2)`);
      await admin.query(`INSERT INTO ${db}.c VALUES (1,'x',1),(2,'y',2)`);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();

      await admin.query(`INSERT INTO ${db}.users VALUES (5,'e',5),(6,'f',6)`);
      await admin.query(`UPDATE ${db}.users SET n = n + 100 WHERE id <= 3`);
      await admin.query(`DELETE FROM ${db}.users WHERE id = 4`);
      await admin.query('START TRANSACTION');
      await admin.query(`DELETE FROM ${db}.orders WHERE id = 1`);
      await admin.query(`UPDATE ${db}.users SET id = 40, name = 'moved' WHERE id = 6`);
      await admin.query(`UPDATE ${db}.users SET name = 'f2' WHERE id = 5`);
      await admin.query(`UPDATE ${db}.c SET v = v + 1, a = a + 10`);
      await admin.query(`INSERT INTO ${db}.orders VALUES (3,5)`);
      await admin.query('COMMIT');
      await admin.query(`UPDATE ${db}.users SET name = 'zz' WHERE id = 6`);
      await admin.query(`INSERT INTO ${db}.users VALUES (9,'nine',9)`);
      await admin.query(`DELETE FROM ${db}.users WHERE id = 9`);

      const { plan } = await findAndPlan(env, 'users', since);
      expect(plan.applicable).toBe(true);
      const res = await plan.apply();
      expect(res.tables.map((t) => t.table).sort()).toEqual(['c', 'orders', 'users']);
      expectSame(before, await snapshotAll(env));
    });
  });

  it('applies a plan read from a file, with an equal result', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,1),(2,2)`);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET v = 9`);
      const { plan } = await findAndPlan(env, 't', since);
      const parsed = parsePlan(serializePlan(plan));
      await env.undo().apply(parsed);
      expectSame(before, await snapshotAll(env));
    });
  });

  it('refuses a plan that is not applicable, with no writes', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (a INT, v INT) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,1)`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET v = 2`);
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.applicable).toBe(false);
      const snap = await snapshotAll(env);
      await expect(plan.apply()).rejects.toBeInstanceOf(ApplyRefusedError);
      expectSame(snap, await snapshotAll(env));
    });
  });

  it('refuses values that are not proven exact (JSON decimal, ENUM index 0, geometry) and leaves the table byte-identical', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, j JSON, e ENUM('a','b'), g POINT) ENGINE=InnoDB`);
      await admin.query("SET SESSION sql_mode = ''");
      await admin.query(`INSERT INTO ${db}.t VALUES (1, CAST(1.5 AS JSON), 'nope', ST_GeomFromText('POINT(1 2)'))`);
      await admin.query("SET SESSION sql_mode = DEFAULT");
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET j = '{"a": 2}', e = 'a', g = ST_GeomFromText('POINT(3 4)')`);
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.refusals.map((r) => r.code)).toContain('unproven-column');
      const damaged = await snapshotAll(env);
      await expect(plan.apply()).rejects.toBeInstanceOf(ApplyRefusedError);
      expectSame(damaged, await snapshotAll(env));
    });
  });
});
