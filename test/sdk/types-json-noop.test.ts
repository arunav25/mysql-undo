// MySQL skips an UPDATE that sets a JSON value equal to the stored one (2 and 2.0). Such a restore must never
// commit as "done": the plan refuses it by name, apply refuses it, and the script never runs a statement.
import mysql from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import { ApplyRefusedError, parsePlan, serializePlan } from '../../src/index.js';
import { jsonTextsMayBeEqual } from '../../src/json/noop.js';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';
import { allCommented, expectSame, findAndPlan, snapshotAll } from '../helpers/plan.js';
import { editPlanFile } from '../helpers/apply.js';

// stored (to restore), then the value the damage left behind: equal for the server, different as text
const PAIRS: Array<[string, string, string]> = [
  ['2.0 to 2', '2.0', '2'],
  ['2 to 2.0', '2', '2.0'],
  ['-0.0 to 0.0', '-0.0', '0.0'],
  ['0.0 to -0.0', '0.0', '-0.0'],
  ['nested in an array', '[1, 2.0, "a"]', '[1, 2, "a"]'],
  ['nested in an object', '{"a": {"b": [0.0]}}', '{"a": {"b": [-0.0]}}'],
];

describe('jsonTextsMayBeEqual', () => {
  it('says "maybe" for numbers of another kind or zero signs, and "no" for different structure or integers', () => {
    expect(jsonTextsMayBeEqual('2.0', '2')).toBe(true);
    expect(jsonTextsMayBeEqual('-0.0', '0.0')).toBe(true);
    expect(jsonTextsMayBeEqual('[1, {"a": 2.0}]', '[1, {"a": 2}]')).toBe(true);
    expect(jsonTextsMayBeEqual('1', '2')).toBe(false);
    expect(jsonTextsMayBeEqual('0', '0.1')).toBe(false);
    expect(jsonTextsMayBeEqual('9007199254740993', '9007199254740992.0')).toBe(true);
    expect(jsonTextsMayBeEqual('0.5', '0.6')).toBe(false);
    expect(jsonTextsMayBeEqual('{"a": 1}', '{"b": 1}')).toBe(false);
    expect(jsonTextsMayBeEqual('"2"', '"2.0"')).toBe(false);
    expect(jsonTextsMayBeEqual('[2]', '2')).toBe(false);
    expect(jsonTextsMayBeEqual('1', '1')).toBe(false);
  });
});

describe.each(servers)('MySQL $version: JSON updates the server would skip', ({ uri }) => {
  it.each(PAIRS)('%s: refused by plan, apply and script, nothing changes', async (_name, stored, left) => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, j JSON NOT NULL, n INT NOT NULL) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1, CAST('${stored}' AS JSON), 1), (2, CAST('"keep"' AS JSON), 2)`);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      await admin.query('START TRANSACTION');
      await admin.query(`UPDATE ${db}.t SET j = CAST('"mid"' AS JSON) WHERE id = 1`);
      await admin.query(`UPDATE ${db}.t SET j = CAST('${left}' AS JSON) WHERE id = 1`);
      await admin.query(`UPDATE ${db}.t SET j = CAST('"damaged"' AS JSON) WHERE id = 2`);
      await admin.query('COMMIT');
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.applicable).toBe(false);
      const why = plan.refusals.map((r) => r.reason).join('\n');
      expect(why).toContain('t.j');
      expect(why).toContain('skips an UPDATE');
      expect(allCommented(plan.sql)).toBe(true);
      const damaged = await snapshotAll(env);
      await expect(plan.apply()).rejects.toThrow();
      for (const flags of [[], ['-FOUND_ROWS']]) {
        const c = await mysql.createConnection({ uri: env.dbUri, multipleStatements: true, flags });
        try {
          await c.query(plan.sql);
        } finally {
          await c.end();
        }
        expectSame(damaged, await snapshotAll(env));
      }
      expect(before.size).toBe(damaged.size);
    });
  });

  it('restores the value when another column changed too, in a transaction with other rows', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, j JSON NOT NULL, n INT NOT NULL) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1, CAST('2.0' AS JSON), 1), (2, CAST('[-0.0]' AS JSON), 2), (3, CAST('{"a": 1}' AS JSON), 3)`);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      await admin.query('START TRANSACTION');
      await admin.query(`UPDATE ${db}.t SET j = CAST('2' AS JSON), n = 10 WHERE id = 1`);
      await admin.query(`UPDATE ${db}.t SET j = CAST('[0.0]' AS JSON), n = 20 WHERE id = 2`);
      await admin.query(`UPDATE ${db}.t SET j = CAST('{"a": 2}' AS JSON) WHERE id = 3`);
      await admin.query('COMMIT');
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.refusals).toEqual([]);
      expect((await plan.apply()).status).toBe('committed');
      expectSame(before, await snapshotAll(env));
    });
  });

  it('refuses a plan file that asks for such an update, before any statement', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, j JSON NOT NULL) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1, CAST('1' AS JSON))`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET j = CAST('3' AS JSON) WHERE id = 1`);
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.applicable).toBe(true);
      const text = editPlanFile(serializePlan(plan), (p) => {
        const op = p.operations[0];
        op.target.j = '2.0';
        op.expect.j = '2';
      });
      const snap = await snapshotAll(env);
      const err = await env.undo().apply(parsePlan(text)).then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(ApplyRefusedError);
      expect((err as ApplyRefusedError).message + JSON.stringify((err as ApplyRefusedError).reasons)).toContain('skips an UPDATE');
      expectSame(snap, await snapshotAll(env));
    });
  });

  it('still restores a JSON-only change that is certainly different', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, j JSON NOT NULL) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1, CAST('[1, 2.5, "a"]' AS JSON)), (2, CAST('{"k": 7}' AS JSON))`);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET j = CAST('[1, 2.6, "a"]' AS JSON) WHERE id = 1`);
      await admin.query(`UPDATE ${db}.t SET j = CAST('{"k": 8}' AS JSON) WHERE id = 2`);
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.refusals).toEqual([]);
      expect((await plan.apply()).status).toBe('committed');
      expectSame(before, await snapshotAll(env));
    });
  });
});
