// JSON is exact per value. Each case says what the reader must do: render the exact text MySQL prints, or refuse
// with a named reason. A change in either direction fails a test. Runs on MySQL 8.0 and 8.4 (real binlog).
import type { RowDataPacket } from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import { renderDouble } from '../../src/json/jsonb.js';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';
import { expectSame, findAndPlan, snapshotAll } from '../helpers/plan.js';

interface Case { name: string; expr: string; refused?: string }

const q = (hex: string) => `CAST(JSON_QUOTE(CONVERT(0x${hex} USING utf8mb4)) AS JSON)`;
const CASES: Case[] = [
  { name: 'object with array', expr: `CAST('{"a": 1, "b": [1, 2, 3]}' AS JSON)` },
  { name: 'double 0.1', expr: `CAST('0.1' AS JSON)` },
  { name: 'double 100.0 keeps .0', expr: `CAST('100.0' AS JSON)` },
  { name: 'double 1e-5', expr: `CAST('1e-5' AS JSON)` },
  { name: 'double 123.456', expr: `CAST('[123.456, -0.5, 99.99, 1.5e3]' AS JSON)` },
  { name: 'double 0.0', expr: `CAST('0.0' AS JSON)` },
  { name: 'double -0.0', expr: `CAST('-0.0' AS JSON)` },
  { name: 'double 1e15 (outside the proven band)', expr: `CAST('1e15' AS JSON)`, refused: 'json-double-unproven' },
  { name: 'double 1e-6 (outside the proven band)', expr: `CAST('1e-6' AS JSON)`, refused: 'json-double-unproven' },
  { name: 'double 0.30000000000000004 (17 digits)', expr: `CAST('0.30000000000000004' AS JSON)`, refused: 'json-double-unproven' },
  { name: 'double 1e308', expr: `CAST('1e308' AS JSON)`, refused: 'json-double-unproven' },
  { name: 'double 5e-324', expr: `CAST('5e-324' AS JSON)`, refused: 'json-double-unproven' },
  { name: 'int64 min and max', expr: `CAST('[-9223372036854775808, 9223372036854775807, 0, -1, 32768, -32769, 2147483648]' AS JSON)` },
  { name: 'integers around 2^32 and 2^63', expr: `CAST('[4294967295, 4294967296, 2147483647, 2147483648, 9223372036854775808, -2147483648, -2147483649]' AS JSON)` },
  { name: 'uint64 max', expr: `CAST('18446744073709551615' AS JSON)` },
  { name: '2^53+1', expr: `CAST('9007199254740993' AS JSON)` },
  { name: 'unsigned tag for a small integer', expr: `CAST(CAST(5 AS UNSIGNED) AS JSON)`, refused: 'json-integer-kind' },
  { name: 'decimal', expr: `CAST(1.5 AS JSON)`, refused: 'json-decimal' },
  { name: 'opaque datetime', expr: `CAST(CAST('2020-01-02 03:04:05' AS DATETIME) AS JSON)`, refused: 'json-opaque-value' },
  { name: 'opaque blob', expr: `CAST(0x4142 AS JSON)`, refused: 'json-opaque-value' },
  { name: 'decimal inside an array', expr: `JSON_ARRAY(1, CAST(2.5 AS DECIMAL(5,2)))`, refused: 'json-decimal' },
  { name: 'key order: length then bytes', expr: `CAST('{"b": 1, "a": 2, "aa": 3, "": 4, "10": 5, "9": 6}' AS JSON)` },
  { name: 'key __proto__ and constructor', expr: `CAST('{"__proto__": 1, "constructor": {"__proto__": [1]}}' AS JSON)` },
  { name: 'unicode and 4-byte', expr: `CAST('{"ké": "héllo \u{1F600} 世界"}' AS JSON)` },
  { name: 'escapes', expr: q('6100011f225c2f7f09') },
  { name: 'control characters', expr: q('080c0a0d09') },
  { name: 'U+2028 and a BOM', expr: q('e280a8efbbbf') },
  { name: 'empty string, object, array', expr: `CAST('["", {}, []]' AS JSON)` },
  { name: 'JSON null', expr: `CAST('null' AS JSON)` },
  { name: 'true and false', expr: `CAST('[true, false, null]' AS JSON)` },
  { name: 'depth 100', expr: `CAST(CONCAT(REPEAT('[', 100), REPEAT(']', 100)) AS JSON)` },
  { name: 'large array (more than 64 KiB)', expr: `CAST(CONCAT('[', REPEAT('100000, ', 20000), '7]') AS JSON)` },
  { name: 'large object', expr: `CAST('{${Array.from({ length: 12000 }, (_, n) => `"k${String(n).padStart(6, '0')}": ${n * 1000}`).join(', ')}}' AS JSON)` },
  { name: 'string over 1 MiB', expr: `CAST(CONCAT('"', REPEAT('a', 1100000), '"') AS JSON)`, refused: 'json-too-large' },
];

describe.each(servers)('MySQL $version: JSON values', ({ uri }) => {
  it('renders the text MySQL prints for every proven case, and refuses the rest by name', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, j JSON NULL, note VARCHAR(10)) ENGINE=InnoDB`);
      const since = await env.cleanWindow();
      for (const [i, c] of CASES.entries()) await admin.query(`INSERT INTO ${db}.t VALUES (${i + 1}, ${c.expr}, NULL)`);
      const [server] = await admin.query<RowDataPacket[]>(`SELECT id, CAST(j AS CHAR) AS txt FROM ${db}.t ORDER BY id`);
      const found = await env.undo({ maxMemoryBytes: 1 << 30 }).find({ table: 't', since });
      const changes = found.transactions.flatMap((t) => t.changes);
      expect(changes).toHaveLength(CASES.length);
      const reasons = new Map(found.transactions.flatMap((t) => t.unproven).map((u) => [u.reason, u.rows]));
      for (const [i, c] of CASES.entries()) {
        const got = changes[i]?.after?.j;
        if (c.refused) {
          expect(got, c.name).toBeInstanceOf(Buffer);
          expect(reasons.has(c.refused), `${c.name}: reason ${c.refused}; have ${[...reasons.keys()].join(', ')}`).toBe(true);
        } else {
          expect(got, c.name).toBe(server[i]?.txt);
        }
      }
      for (const r of new Set(CASES.flatMap((c) => (c.refused ? [c.refused] : [])))) expect(reasons.has(r), r).toBe(true);
    });
  });

  it('restores every proven value: damage, find, plan, apply, exact match', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, j JSON NULL, other INT) ENGINE=InnoDB`);
      const good = CASES.flatMap((c, i) => (c.refused ? [] : [i + 1]));
      for (const [i, c] of CASES.entries()) if (!c.refused) await admin.query(`INSERT INTO ${db}.t VALUES (${i + 1}, ${c.expr}, 1)`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1000, NULL, 2), (1001, CAST('{"keep": true}' AS JSON), 3)`);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      await admin.query('START TRANSACTION');
      await admin.query(`UPDATE ${db}.t SET j = CAST('{"damaged": [1, 2.5, "x"]}' AS JSON) WHERE id IN (${good.join(',')}, 1000)`);
      await admin.query(`DELETE FROM ${db}.t WHERE id = 1001`);
      await admin.query(`INSERT INTO ${db}.t VALUES (2000, CAST('[1]' AS JSON), 9)`);
      await admin.query('COMMIT');
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.refusals).toEqual([]);
      const res = await plan.apply();
      expect(res.status).toBe('committed');
      expectSame(before, await snapshotAll(env));
      const [json] = await admin.query<RowDataPacket[]>(`SELECT id, JSON_TYPE(j) AS t FROM ${db}.t WHERE id < 100 ORDER BY id`);
      expect(json.length).toBe(good.length);
    });
  });

  it('prints every double inside the proven band as the server does, and the server reads the text back to the same double', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      // Seeded, so a failure can be repeated. Mixed digit counts (1 to 17) and exponents across and beyond the band.
      let seed = 987654321;
      const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
      const values: number[] = [0.1, 0.5, 1.5, 2.675, 4.35, 1e-5, 1e14, 99999999999999, 0.1 + 0.2, 1 / 3, 1e15, 1e-6];
      while (values.length < 400) {
        const digits = 1 + Math.floor(rnd() * 17);
        const mantissa = Math.floor(rnd() * 10 ** digits);
        const exp = Math.floor(rnd() * 24) - 9;
        const x = Number(`${mantissa}e${exp - digits + 1}`) * (rnd() < 0.3 ? -1 : 1);
        if (Number.isFinite(x)) values.push(x);
      }
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, j JSON) ENGINE=InnoDB`);
      const since = await env.cleanWindow();
      for (const [i, x] of values.entries()) await admin.execute(`INSERT INTO ${db}.t VALUES (?, JSON_ARRAY(?))`, [i, x]);
      const [server] = await admin.query<RowDataPacket[]>(`SELECT id, CAST(j AS CHAR) AS txt FROM ${db}.t ORDER BY id`);
      const changes = (await env.undo().find({ table: 't', since })).transactions.flatMap((t) => t.changes);
      expect(changes).toHaveLength(values.length);
      let accepted = 0;
      for (const [i, x] of values.entries()) {
        const got = changes[i]?.after?.j;
        const expected = renderDouble(x);
        if (expected === null) {
          expect(got, String(x)).toBeInstanceOf(Buffer);
        } else {
          accepted += 1;
          expect(got, String(x)).toBe(server[i]?.txt);
          expect(got, String(x)).toBe(`[${expected}]`);
        }
      }
      expect(accepted).toBeGreaterThan(150);
      // Written back from the text, the server holds the same doubles (compared as the server's own text).
      const keep = values.flatMap((x, i) => (renderDouble(x) === null ? [] : [i]));
      const before = await snapshotAll(env);
      const since2 = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET j = CAST('[0]' AS JSON) WHERE id IN (${keep.join(',')})`);
      const { plan } = await findAndPlan(env, 't', since2);
      expect(plan.refusals).toEqual([]);
      expect((await plan.apply()).status).toBe('committed');
      expectSame(before, await snapshotAll(env));
    });
  }, 120_000);

  it('refuses a refused value by column and reason, and still shows the preview', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, j JSON NULL) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1, CAST('{"a": 1}' AS JSON)), (2, CAST(2.5 AS JSON)), (3, CAST('1e308' AS JSON))`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET j = CAST('[0]' AS JSON)`);
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.applicable).toBe(false);
      const why = plan.refusals.map((r) => r.reason).join("\n");
      expect(why).toContain('t.j');
      expect(why).toMatch(/json-decimal|json-double-unproven/);
      expect(plan.sql).toContain('unproven');
      const damaged = await snapshotAll(env);
      await expect(plan.apply()).rejects.toThrow();
      expectSame(damaged, await snapshotAll(env));
    });
  });

  it('detects a changed JSON value as a conflict, and tells SQL NULL from JSON null', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, j JSON) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1, CAST('{"n": 1}' AS JSON)), (2, CAST('{"n": 1}' AS JSON))`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET j = CAST('null' AS JSON) WHERE id = 1`);
      await admin.query(`UPDATE ${db}.t SET j = CAST('{"n": 2}' AS JSON) WHERE id = 2`);
      const undo = env.undo();
      const found = await undo.find({ table: 't', since });
      await admin.query(`UPDATE ${db}.t SET j = NULL WHERE id = 1`);
      await admin.query(`UPDATE ${db}.t SET j = CAST('{"n": 3}' AS JSON) WHERE id = 2`);
      const plan = await undo.plan(found);
      expect(plan.conflicts.map((c) => [c.kind, c.key.id, c.columns]).sort((a, b) => Number(a[1]) - Number(b[1]))).toEqual([
        ['value-changed', 1, ['j']],
        ['value-changed', 2, ['j']],
      ]);
      expect(plan.applicable).toBe(false);
    });
  });
});
