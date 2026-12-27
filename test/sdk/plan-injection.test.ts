import { describe, expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';
import { allCommented, expectSame, findAndPlan, hostileSession, runSql, snapshotAll } from '../helpers/plan.js';

const SESSIONS: Array<[string, string[]]> = [
  ['default', []],
  ['NO_BACKSLASH_ESCAPES', ["SET SESSION sql_mode = 'NO_BACKSLASH_ESCAPES'"]],
  ['ANSI_QUOTES', ["SET SESSION sql_mode = 'ANSI_QUOTES,PIPES_AS_CONCAT'"]],
  ['latin1 and +05:00', hostileSession],
];

const HOSTILE = [
  "'; DROP TABLE victim; -- ",
  "\\'; DROP TABLE victim; -- \\",
  '`; DROP TABLE victim; -- `',
  'a\u0000b',
  'line1\nline2\r\n-- not a comment\n',
  '"; DROP TABLE victim; -- "',
  "''''",
  '\\\\\\',
  '/* */   \u{1F600}',
];

describe.each(servers)('MySQL $version: hostile names and values stay inert', ({ uri }) => {
  it.each(SESSIONS)('under %s', async (_name, session) => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      const table = 'we`ird\'t"; DROP TABLE victim';
      const col = 'c`o\'l"\\ -- x';
      const q = (n: string) => admin.escapeId(n);
      await admin.query(`CREATE TABLE ${db}.victim (id INT PRIMARY KEY) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.victim VALUES (1),(2)`);
      await admin.query(`CREATE TABLE ${db}.${q(table)} (id INT PRIMARY KEY, ${q(col)} TEXT CHARACTER SET utf8mb4, ${q('b`b')} BLOB) ENGINE=InnoDB`);
      for (const [i, v] of HOSTILE.entries()) {
        await admin.query(`INSERT INTO ${db}.${q(table)} VALUES (?, ?, ?)`, [i, v, Buffer.from(v, 'utf8')]);
      }
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      for (const [i, v] of HOSTILE.entries()) {
        await admin.query(`UPDATE ${db}.${q(table)} SET ${q(col)} = ?, ${q('b`b')} = ? WHERE id = ?`, [`${v}!`, Buffer.from(`${v}!`), i]);
      }
      await admin.query(`DELETE FROM ${db}.${q(table)} WHERE id IN (0, 1)`);
      await admin.query(`INSERT INTO ${db}.${q(table)} VALUES (100, ?, ?)`, [HOSTILE[0], Buffer.from(HOSTILE[1] as string)]);

      const { plan } = await findAndPlan(env, table, since);
      expect(plan.refusals).toEqual([]);
      expect(plan.conflicts).toEqual([]);
      // 2 inserts (deleted rows), 7 updates, 1 delete (the new row). Each is one line, so no value holds a raw newline.
      const body = plan.sql.split('\n').filter((l) => l.startsWith('UPDATE') || l.startsWith('INSERT') || l.startsWith('DELETE'));
      expect(body.length).toBe(10);
      expect(plan.sql).not.toContain('-- not a comment');
      await runSql(env, plan.sql, session);
      expectSame(before, await snapshotAll(env));
      const [[v]] = (await admin.query(`SELECT COUNT(*) AS n FROM ${db}.victim`)) as unknown as [Array<{ n: number }>];
      expect(Number(v?.n)).toBe(2);
    });
  });

  it('refuses a name with a newline instead of writing it', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      const table = 'a\nb';
      await admin.query(`CREATE TABLE ${db}.${admin.escapeId(table)} (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.${admin.escapeId(table)} VALUES (1,1)`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.${admin.escapeId(table)} SET v = 2`);
      const { plan } = await findAndPlan(env, table, since);
      expect(plan.refusals.map((r) => r.code)).toEqual(['unsupported-identifier']);
      expect(allCommented(plan.sql)).toBe(true);
      expect(plan.sql).not.toContain('a\nb');
    });
  });

  it('a hand-edited find result with an injection string is written as hex or refused', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, s VARCHAR(100)) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,'a')`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET s = 'b' WHERE id = 1`);
      const undo = env.undo();
      const found = await undo.find({ table: 't', since });
      const evil = "x'); DROP TABLE victim; --";
      const edited = structuredClone(found);
      (edited.transactions[0]?.changes[0]?.before as Record<string, unknown>).s = evil;
      const plan = await undo.plan(edited);
      expect(plan.sql).not.toContain('DROP TABLE');
      expect(plan.sql).toContain(Buffer.from(evil).toString('hex'));
      (edited.transactions[0]?.changes[0]?.before as Record<string, unknown>).s = { type: 'Buffer', data: [1] };
      const refused = await undo.plan(edited);
      expect(refused.refusals.map((r) => r.code)).toContain('unsupported-value');
    });
  });
});
