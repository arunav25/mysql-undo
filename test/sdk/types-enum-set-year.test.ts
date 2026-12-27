// ENUM and SET are read as the stored index and bit mask, YEAR 0000 as 0. Labels never matter, so commas,
// quotes, backslashes, empty and 4-byte labels restore exactly. Index 0 (the invalid-value marker) stays refused.
import type { RowDataPacket } from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';
import { expectSame, findAndPlan, snapshotAll } from '../helpers/plan.js';

const members = (n: number) => Array.from({ length: n }, (_, i) => `'m${i}'`).join(',');

describe.each(servers)('MySQL $version: ENUM, SET and YEAR', ({ uri }) => {
  it('restores odd labels, a 64-member SET, the empty set and YEAR 0000 exactly', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(
        `CREATE TABLE ${db}.t (id INT PRIMARY KEY,
           e ENUM('a,b', 'it''s', 'back\\\\slash', 'é', '😀', '', 'plain', 'a b') NULL,
           s SET('it''s', 'back\\\\slash', 'é', '😀', 'plain', '') NULL,
           big SET(${members(64)}) NULL,
           e2 ENUM(${members(300)}) NULL,
           y YEAR NULL, y4 YEAR(4) NULL) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`,
      );
      await admin.query(
        `INSERT INTO ${db}.t VALUES
          (1, 'a,b', 'it''s', 'm0', 'm299', 0, 1901),
          (2, 'it''s', 'it''s', 'm63,m0', 'm150', 2155, 2000),
          (3, 'back\\\\slash', 'back\\\\slash,é', 'm31,m32', 'm255', 1901, 0),
          (4, 'é', 'é,😀', 'm0,m1,m2,m3,m4,m5,m6,m7,m8,m9,m10,m11,m12,m13,m14,m15,m16,m17,m18,m19,m20,m21,m22,m23,m24,m25,m26,m27,m28,m29,m30,m31,m32,m33,m34,m35,m36,m37,m38,m39,m40,m41,m42,m43,m44,m45,m46,m47,m48,m49,m50,m51,m52,m53,m54,m55,m56,m57,m58,m59,m60,m61,m62,m63', 'm256', 1999, 1999),
          (5, '😀', 'plain', 'm63', 'm1', 2024, 2024),
          (6, '', '', '', 'm0', 0, 0),
          (7, 'plain', 'plain,😀', 'm62', 'm2', 2000, 2000),
          (8, 'a b', NULL, NULL, NULL, NULL, NULL)`,
      );
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      await admin.query('START TRANSACTION');
      await admin.query(`UPDATE ${db}.t SET e = 'plain', s = 'plain', big = 'm1', e2 = 'm0', y = 1901, y4 = 2155 WHERE id <= 7`);
      await admin.query(`DELETE FROM ${db}.t WHERE id = 8`);
      await admin.query(`INSERT INTO ${db}.t (id, e, s, big, e2, y) VALUES (9, 'é', 'é', 'm0', 'm0', 0)`);
      await admin.query('COMMIT');

      const { plan, found } = await findAndPlan(env, 't', since);
      expect(found.transactions[0]?.unproven).toEqual([]);
      expect(plan.refusals).toEqual([]);
      // The reader returns the index and mask, not labels.
      const first = found.transactions[0]?.changes.find((c) => c.before?.id === 1);
      expect(first?.before).toMatchObject({ e: 1, s: '1', big: '1', e2: 300, y: 0, y4: 1901 });
      expect(found.transactions[0]?.changes.find((c) => c.before?.id === 4)?.before?.big).toBe('18446744073709551615');
      expect(found.transactions[0]?.changes.find((c) => c.before?.id === 6)?.before).toMatchObject({ e: 6, s: '0', big: '0', y: 0 });
      expect((await plan.apply()).status).toBe('committed');
      expectSame(before, await snapshotAll(env));
      // YEAR 0000 stays 0000 (not 1900) and the empty label stays index 6.
      const [r] = await admin.query<RowDataPacket[]>(`SELECT y+0 AS y, e+0 AS e, s+0 AS s FROM ${db}.t WHERE id = 6`);
      expect([Number(r[0]?.y), Number(r[0]?.e), Number(r[0]?.s)]).toEqual([0, 6, 0]);
    });
  });

  it('refuses ENUM index 0 by column and reason, and a strict-mode write of it is rejected by the server', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, e ENUM('a','b') NULL, s SET('x','y') NULL) ENGINE=InnoDB`);
      await admin.query("SET SESSION sql_mode = ''");
      await admin.query(`INSERT INTO ${db}.t VALUES (1, 'nope', 'x')`);
      await admin.query("SET SESSION sql_mode = DEFAULT");
      const [r] = await admin.query<RowDataPacket[]>(`SELECT e+0 AS e FROM ${db}.t`);
      expect(r[0]?.e).toBe(0);
      // Why index 0 is refused: strict mode will not write it back.
      await expect(admin.query(`INSERT INTO ${db}.t VALUES (2, 0, NULL)`)).rejects.toThrow();
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET e = 'a'`);
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.applicable).toBe(false);
      expect(plan.refusals.map((x) => x.reason).join('\n')).toMatch(/t\.e.*enum-index-0/);
      expect(plan.sql).toContain('unproven');
    });
  });

  it('detects a changed ENUM, SET or YEAR value as a conflict', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, e ENUM('a','b'), s SET('x','y'), y YEAR) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1, 'a', 'x', 2000)`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET e = 'b', s = 'x,y', y = 0`);
      const undo = env.undo();
      const found = await undo.find({ table: 't', since });
      await admin.query(`UPDATE ${db}.t SET e = 'a', s = 'y', y = 1901`);
      const plan = await undo.plan(found);
      expect(plan.conflicts).toMatchObject([{ kind: 'value-changed', columns: ['e', 's', 'y'] }]);
    });
  });
});
