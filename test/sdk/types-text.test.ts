// Text in every charset is read and written as the stored bytes. A charset is allowed in apply only when this test
// proves it on MySQL 8.0 and 8.4; the others must be refused with a named reason.
import type { RowDataPacket } from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import { PROVEN_CHARSETS } from '../../src/values.js';
import { servers } from '../helpers/servers.js';
import { withDb, type Env } from '../helpers/sdk.js';
import { expectSame, findAndPlan, snapshotAll } from '../helpers/plan.js';

/** Byte strings that the server accepts as text of the charset: ASCII forms and seeded random samples. */
async function samples(env: Env, cs: string): Promise<string[]> {
  const { admin } = env;
  const out = new Set<string>();
  for (const text of ['', 'abc', 'ab  ', ' lead', 'a\\b~c', "q'\"`;--"]) {
    const [r] = await admin.query<RowDataPacket[]>(`SELECT HEX(CONVERT(_utf8mb4 ? USING ${cs})) AS h`, [text]);
    if (r[0]?.h !== null && r[0]?.h !== undefined) out.add(String(r[0].h));
  }
  let seed = 12345 + cs.length;
  const next = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff);
  for (let tries = 0; tries < 400 && out.size < 24; tries++) {
    const len = 1 + (next() % 4);
    const hex = Array.from({ length: len }, () => (next() % 255 + 1).toString(16).padStart(2, '0')).join('');
    out.add(hex);
  }
  return [...out];
}

describe.each(servers)('MySQL $version: text in every charset', ({ uri }) => {
  it('round trips the stored bytes for each proven charset, and refuses the others by name', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      const [list] = await admin.query<RowDataPacket[]>('SHOW CHARACTER SET');
      const charsets = list.map((r) => String(r.Charset)).filter((c) => c !== 'binary');
      expect(charsets.length).toBeGreaterThan(30);
      for (const p of PROVEN_CHARSETS) {
        if (p !== 'utf8') expect(charsets, `${p} must be a charset of this server`).toContain(p);
      }
      const tables = new Map<string, string[]>();
      for (const [i, cs] of charsets.entries()) {
        const t = `t${i}`;
        await admin.query(`CREATE TABLE ${db}.${t} (id INT PRIMARY KEY, v VARCHAR(40) CHARACTER SET ${cs}, c CHAR(12) CHARACTER SET ${cs}, x TEXT CHARACTER SET ${cs}) ENGINE=InnoDB`);
        const rows = await samples(env, cs);
        tables.set(cs, rows);
        let accepted = 0;
        for (const hex of rows) {
          // Strict mode refuses bytes that are not text of the charset (or too long for the column).
          try {
            await admin.query(`INSERT INTO ${db}.${t} VALUES (${accepted + 1}, _${cs} X'${hex}', _${cs} X'${hex}', _${cs} X'${hex}')`);
            accepted += 1;
          } catch {
            // not valid text of this charset
          }
        }
        expect(accepted, `${cs}: samples accepted`).toBeGreaterThanOrEqual(3);
        await admin.query(`INSERT INTO ${db}.${t} VALUES (99, NULL, NULL, NULL)`);
      }
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      for (const [i, cs] of charsets.entries()) {
        await admin.query(`UPDATE ${db}.t${i} SET v = _${cs} X'', c = NULL, x = CONVERT(_utf8mb4 'z' USING ${cs})`);
      }
      const verdict: Record<string, string> = {};
      for (const [i, cs] of charsets.entries()) {
        const { plan } = await findAndPlan(env, `t${i}`, since);
        if (PROVEN_CHARSETS.has(cs)) {
          expect(plan.refusals, cs).toEqual([]);
          const res = await plan.apply();
          expect(res.status, cs).toBe('committed');
          verdict[cs] = 'exact';
        } else {
          expect(plan.applicable, cs).toBe(false);
          expect(plan.refusals.map((r) => r.reason).join(' '), cs).toMatch(new RegExp(`t${i}\\.[vcx].*charset ${cs} is not proven`));
          verdict[cs] = 'refused';
        }
      }
      // Every table that was applied equals its snapshot. A refused table is still damaged.
      const after = await snapshotAll(env);
      for (const [i, cs] of charsets.entries()) {
        const a = new Map([[`t${i}`, before.get(`t${i}`)!]]);
        const b = new Map([[`t${i}`, after.get(`t${i}`)!]]);
        if (verdict[cs] === 'exact') expectSame(a, b);
      }
      // The charsets that stay refused are exactly those that are not in PROVEN_CHARSETS.
      expect(Object.entries(verdict).filter(([, v]) => v === 'refused').map(([k]) => k).sort()).toEqual([]);
    });
  }, 600_000);
});

describe.each(servers)('MySQL $version: text collations, invalid bytes and conflicts', ({ uri }) => {
  it('keeps trailing spaces of NO PAD and binary collations, and the raw bytes of invalid text', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      const defs: Array<[string, string]> = [
        ['a', 'utf8mb4 COLLATE utf8mb4_0900_ai_ci'], ['b', 'utf8mb4 COLLATE utf8mb4_0900_bin'], ['c', 'utf8mb4 COLLATE utf8mb4_bin'],
        ['d', 'latin1 COLLATE latin1_bin'], ['e', 'utf16 COLLATE utf16_bin'], ['f', 'sjis COLLATE sjis_bin'], ['g', 'ucs2 COLLATE ucs2_general_ci'],
      ];
      await admin.query(
        `CREATE TABLE ${db}.t (id INT PRIMARY KEY, ${defs.map(([n, d]) => `${n}v VARCHAR(30) CHARACTER SET ${d}, ${n}c CHAR(30) CHARACTER SET ${d}`).join(', ')}) ENGINE=InnoDB`,
      );
      const lit = (cs: string, text: string) => `CONVERT(_utf8mb4 '${text}' USING ${cs})`;
      for (const [id, text] of [[1, 'ab  '], [2, '  '], [3, 'AB'], [4, ' x '], [5, '']] as const) {
        await admin.query(`INSERT INTO ${db}.t VALUES (${id}, ${defs.map(([, d]) => `${lit(d.split(' ')[0] as string, text)}, ${lit(d.split(' ')[0] as string, text)}`).join(', ')})`);
      }
      // Bytes that are not text of the charset (non-strict session only).
      await admin.query("SET SESSION sql_mode = ''");
      await admin.query(`INSERT INTO ${db}.t (id, dv, dc) VALUES (6, CAST(0x80ff41 AS CHAR CHARACTER SET latin1), 'q')`);
      await admin.query("SET SESSION sql_mode = DEFAULT");
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      await admin.query('START TRANSACTION');
      for (const [n, d] of defs) await admin.query(`UPDATE ${db}.t SET ${n}v = ${lit(d.split(' ')[0] as string, 'new')}, ${n}c = NULL WHERE id < 6`);
      await admin.query(`UPDATE ${db}.t SET dv = 'z' WHERE id = 6`);
      await admin.query('COMMIT');
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.refusals).toEqual([]);
      expect((await plan.apply()).status).toBe('committed');
      expectSame(before, await snapshotAll(env));
    });
  });

  it('is not fooled by a change of case or trailing spaces (conflict), nor by a column charset change (schema)', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v VARCHAR(20) CHARACTER SET latin1 COLLATE latin1_swedish_ci) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1, 'abc'), (2, 'abc')`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET v = 'new'`);
      const undo = env.undo();
      const found = await undo.find({ table: 't', since });
      // Equal under the collation, different bytes.
      await admin.query(`UPDATE ${db}.t SET v = 'NEW' WHERE id = 1`);
      await admin.query(`UPDATE ${db}.t SET v = 'new  ' WHERE id = 2`);
      const plan = await undo.plan(found);
      expect(plan.conflicts.map((c) => `${c.kind}:${c.columns?.join(',')}`).sort()).toEqual(['value-changed:v', 'value-changed:v']);
      expect(plan.applicable).toBe(false);

      await admin.query(`UPDATE ${db}.t SET v = 'new'`);
      const found2 = await undo.find({ table: 't', since });
      await admin.query(`ALTER TABLE ${db}.t MODIFY v VARCHAR(20) CHARACTER SET cp1251`);
      const plan2 = await undo.plan(found2);
      expect(plan2.applicable).toBe(false);
      expect(plan2.refusals.map((r) => r.code).join()).toMatch(/schema/);
    });
  });
});
