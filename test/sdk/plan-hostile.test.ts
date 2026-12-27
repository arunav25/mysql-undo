// A hand-edited plan file (with a recomputed checksum) must never put its text into SQL. Cells of ENUM, SET, JSON and
// text are checked against the live column before apply sends any write.
import { describe, expect, it } from 'vitest';
import { ApplyRefusedError, parsePlan, PlanFileError, serializePlan } from '../../src/index.js';
import { editPlanFile } from '../helpers/apply.js';
import { startProxy } from '../helpers/proxy.js';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';
import { expectSame, findAndPlan, snapshotAll } from '../helpers/plan.js';

const HOSTILE = "x'; DROP TABLE t; --";

describe.each(servers)('MySQL $version: hostile plan files', ({ uri }) => {
  it('refuses forged ENUM, SET, JSON and text cells, and never sends their text', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(
        `CREATE TABLE ${db}.t (id INT PRIMARY KEY, e ENUM('a','b'), s SET('x','y'), l VARCHAR(20) CHARACTER SET latin1, j JSON, v VARCHAR(20) CHARACTER SET utf8mb4, y YEAR) ENGINE=InnoDB`,
      );
      await admin.query(`INSERT INTO ${db}.t VALUES (1, 'a', 'x', _latin1 X'e9', CAST('{"k": 1}' AS JSON), 'v', 2000)`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET e = 'b', s = 'y', l = 'z', j = CAST('[0]' AS JSON), v = 'w', y = 2001`);
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.refusals).toEqual([]);
      const text = serializePlan(plan);
      const snap = await snapshotAll(env);

      const forged: Array<[string, string, unknown]> = [
        ['e', 'label', HOSTILE],
        ['e', 'index 0', 0],
        ['e', 'index out of range', 3],
        ['s', 'label', 'x,y'],
        ['s', 'mask out of range', '4'],
        ['s', 'huge mask', '99999999999999999999999'],
        ['s', 'sql in mask', `1${HOSTILE}`],
        ['y', 'year out of range', 1900],
        ['y', 'year text', '2000'],
        ['j', 'sql in json', HOSTILE],
        ['j', 'not canonical', '{"k":1}'],
        ['j', 'bytes', ['b', '7b7d']],
        ['l', 'number in text', 5],
      ];
      const proxy = await startProxy(uri);
      try {
        for (const [col, what, value] of forged) {
          const edited = editPlanFile(text, (p) => {
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            const op = p.operations.find((o: any) => o.kind === 'update');
            op.target[col] = value;
          });
          let plan2;
          try {
            plan2 = parsePlan(edited);
          } catch (e) {
            expect(e, `${col} ${what}`).toBeInstanceOf(PlanFileError);
            continue;
          }
          const err = await env.undo().apply(plan2).then(() => undefined, (e: unknown) => e);
          expect(err, `${col} ${what}`).toBeInstanceOf(ApplyRefusedError);
          expectSame(snap, await snapshotAll(env));
        }
        // Same checks through a proxy: the hostile text never reaches the server.
        const viaProxy = env.undo({ uri: proxy.uri(env.dbUri) } as never);
        const edited = editPlanFile(text, (p) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          const op = p.operations.find((o: any) => o.kind === 'update');
          op.target.e = HOSTILE;
          op.target.j = HOSTILE;
          op.target.s = HOSTILE;
        });
        await expect(viaProxy.apply(parsePlan(edited))).rejects.toBeInstanceOf(ApplyRefusedError);
        expect(proxy.sent()).not.toContain('DROP TABLE');
      } finally {
        await proxy.close();
      }
      expectSame(snap, await snapshotAll(env));
    });
  });

  it('an unknown cell form, such as a charset tag, is a malformed file', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, l VARCHAR(20) CHARACTER SET latin1) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1, 'a')`);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET l = 'b'`);
      const { plan } = await findAndPlan(env, 't', since);
      for (const cell of [['c', 'latin1', '61'], ['b', '61', 'latin1'], ['x', '61'], [['b', '61']]]) {
        const edited = editPlanFile(serializePlan(plan), (p) => {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          p.operations.find((o: any) => o.kind === 'update').target.l = cell;
        });
        expect(() => parsePlan(edited), JSON.stringify(cell)).toThrow(PlanFileError);
      }
    });
  });

  it('quotes and backslashes in ordinary ENUM labels, text and JSON stay exact', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, e ENUM('it''s', 'a\\\\b', '"q"'), v VARCHAR(40) CHARACTER SET latin1, j JSON) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1, 'it''s', _latin1 X'27225c60', CAST(JSON_OBJECT('k', 'it''s \\\\ "x" ;--') AS JSON)), (2, 'a\\\\b', 'ok', NULL)`);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.t SET e = '"q"', v = 'z', j = NULL`);
      const { plan } = await findAndPlan(env, 't', since);
      expect(plan.refusals).toEqual([]);
      expect((await plan.apply()).status).toBe('committed');
      expectSame(before, await snapshotAll(env));
    });
  });
});
