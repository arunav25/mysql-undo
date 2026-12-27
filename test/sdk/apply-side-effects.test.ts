import { describe, expect, it } from 'vitest';
import type mysql from 'mysql2/promise';
import { ApplyFailedError, ApplyRefusedError } from '../../src/index.js';
import { servers } from '../helpers/servers.js';
import { connect, sleep, withDb } from '../helpers/sdk.js';
import { expectSame, findAndPlan, snapshotAll } from '../helpers/plan.js';
import { scenario, withHooks } from '../helpers/apply.js';

describe.each(servers)('MySQL $version: triggers and cascades', ({ uri }) => {
  it('a BEFORE UPDATE trigger that changes a restored value is detected and rolled back', async () => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo, ['CREATE TRIGGER $db.a_bu BEFORE UPDATE ON $db.a FOR EACH ROW BEGIN IF NEW.v = 2 THEN SET NEW.v = 222; END IF; END']);
        const damaged = await snapshotAll(env);
        const err = await s.plan.apply().then(() => undefined, (e: unknown) => e);
        expect(err).toBeInstanceOf(ApplyFailedError);
        expect((err as ApplyFailedError).message).toMatch(/differs in column\(s\) v/);
        expectSame(damaged, await snapshotAll(env));
      });
    });
  });

  it('a BEFORE INSERT trigger that changes a restored value is detected and rolled back', async () => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        // The plan re-inserts b row 2. The trigger exists from the start, but only changes a row once the damage is in place (row 1 holds the damaged value).
        const s = await scenario(env, undo, [
          'CREATE TRIGGER $db.b_bi BEFORE INSERT ON $db.b FOR EACH ROW BEGIN IF NEW.id = 2 AND EXISTS (SELECT 1 FROM $db.b WHERE id = 1 AND v = 99) THEN SET NEW.v = 2020; END IF; END',
        ]);
        const damaged = await snapshotAll(env);
        const err = await s.plan.apply().then(() => undefined, (e: unknown) => e);
        expect(err).toBeInstanceOf(ApplyFailedError);
        expect((err as ApplyFailedError).message).toMatch(/differs in column\(s\) v/);
        expectSame(damaged, await snapshotAll(env));
      });
    });
  });

  it('an AFTER trigger that changes a restored row in another table is detected and rolled back', async () => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo, ['CREATE TRIGGER $db.b_au AFTER UPDATE ON $db.b FOR EACH ROW UPDATE $db.a SET v = 777 WHERE id = 3 AND NEW.v = 10']);
        const damaged = await snapshotAll(env);
        const err = await s.plan.apply().then(() => undefined, (e: unknown) => e);
        expect(err).toBeInstanceOf(ApplyFailedError);
        expectSame(damaged, await snapshotAll(env));
      });
    });
  });

  it('a trigger that writes to an unrelated table commits with the apply and is reported as a warning', async () => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo, [
          'CREATE TABLE $db.log (n INT AUTO_INCREMENT PRIMARY KEY, note VARCHAR(10)) ENGINE=InnoDB',
          "CREATE TRIGGER $db.b_au2 AFTER UPDATE ON $db.b FOR EACH ROW INSERT INTO $db.log (note) VALUES ('upd')",
        ]);
        // The damage fired the trigger too, so the plan undoes that log row. The trigger fires again during apply: a newer row appears.
        const [before] = await env.admin.query<mysql.RowDataPacket[]>(`SELECT MAX(n) AS n FROM ${env.db}.log`);
        const res = await s.plan.apply();
        expect(res.warnings.map((w) => w.code)).toEqual(['trigger']);
        expect(res.warnings[0]?.message).toMatch(/may have changed other tables/);
        const [after] = await env.admin.query<mysql.RowDataPacket[]>(`SELECT MAX(n) AS n FROM ${env.db}.log`);
        expect(Number(after[0]?.n)).toBeGreaterThan(Number(before[0]?.n));
      });
    });
  });

  const cascadeCase = async (uri2: string, ddl: string, damage: string) =>
    withDb(uri2, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.p (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
      await admin.query(ddl.replaceAll('$db', db));
      await admin.query(`INSERT INTO ${db}.p VALUES (1, 1)`);
      const since = await env.cleanWindow();
      await admin.query(damage.replaceAll('$db', db));
      const { plan } = await findAndPlan(env, 'p', since);
      expect(plan.refusals).toEqual([]);
      const snap = await snapshotAll(env);
      const err = await plan.apply().then(() => undefined, (e: unknown) => e);
      expect(err).toBeInstanceOf(ApplyRefusedError);
      expect((err as ApplyRefusedError).reasons.map((r) => r.code)).toContain('cascading-fk');
      expectSame(snap, await snapshotAll(env));
    });

  it.each([
    ['ON DELETE CASCADE, undo of an insert', 'CREATE TABLE $db.c (id INT PRIMARY KEY, pid INT, FOREIGN KEY (pid) REFERENCES $db.p (id) ON DELETE CASCADE) ENGINE=InnoDB', 'INSERT INTO $db.p VALUES (2, 2)'],
    ['ON DELETE SET NULL, undo of an insert', 'CREATE TABLE $db.c (id INT PRIMARY KEY, pid INT NULL, FOREIGN KEY (pid) REFERENCES $db.p (id) ON DELETE SET NULL) ENGINE=InnoDB', 'INSERT INTO $db.p VALUES (2, 2)'],
    ['ON UPDATE CASCADE, undo of a key change', 'CREATE TABLE $db.c (id INT PRIMARY KEY, pid INT, FOREIGN KEY (pid) REFERENCES $db.p (id) ON UPDATE CASCADE) ENGINE=InnoDB', 'UPDATE $db.p SET id = 10 WHERE id = 1'],
  ])('refuses %s', async (_n, ddl, damage) => {
    await cascadeCase(uri, ddl, damage);
  });

  /** Parent p with child table c (no foreign key yet). The plan deletes p row 2 (the damage inserted it). */
  const lateCascade = async (hook: 'afterEarlyCheck' | 'beforeStatement') =>
    withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.p (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
      await admin.query(`CREATE TABLE ${db}.c (id INT PRIMARY KEY, pid INT) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.p VALUES (1, 1)`);
      await admin.query(`INSERT INTO ${db}.c VALUES (1, 2)`);
      const since = await env.cleanWindow();
      await admin.query(`INSERT INTO ${db}.p VALUES (2, 2)`);
      const other = await connect(env.dbUri);
      await other.query('SET SESSION lock_wait_timeout = 30');
      await other.query('SET SESSION foreign_key_checks = 0');
      let alter: Promise<'done' | 'failed'> = Promise.resolve('done');
      const run = () => {
        alter = other.query(`ALTER TABLE ${db}.c ADD FOREIGN KEY (pid) REFERENCES ${db}.p (id) ON DELETE CASCADE`).then(() => 'done' as const, () => 'failed' as const);
      };
      try {
        return await withHooks(
          env,
          hook === 'afterEarlyCheck'
            ? { afterEarlyCheck: async () => { run(); await alter; } }
            : { beforeStatement: async () => { run(); await sleep(1500); } },
          async (undo) => {
            const plan = await undo.plan(await undo.find({ table: 'p', since }));
            const snap = await snapshotAll(env);
            const err = await plan.apply().then(() => undefined, (e: unknown) => e);
            const alterResult = await alter;
            const [p] = await admin.query<mysql.RowDataPacket[]>(`SELECT id FROM ${db}.p ORDER BY id`);
            const [c] = await admin.query<mysql.RowDataPacket[]>(`SELECT id FROM ${db}.c ORDER BY id`);
            return { err, snap, alterResult, p: p.map((x) => Number(x.id)), c: c.map((x) => Number(x.id)) };
          },
        );
      } finally {
        await other.end().catch(() => undefined);
      }
    });

  it('refuses when a cascading key is added to a child table after the early check', async () => {
    const r = await lateCascade('afterEarlyCheck');
    expect(r.alterResult).toBe('done');
    expect(r.err).toBeInstanceOf(ApplyRefusedError);
    expect((r.err as ApplyRefusedError).reasons.map((x) => x.code)).toContain('cascading-fk');
    // No write: the damage row stays in p, and the child row that a cascade would have deleted stays in c.
    expect(r.p).toEqual([1, 2]);
    expect(r.c).toEqual([1]);
  });

  it('a cascading key added after the locks cannot make apply delete child rows', async () => {
    const r = await lateCascade('beforeStatement');
    // Either apply refused (the ALTER ran first), or the ALTER waited for apply's locks and ran after it committed.
    // It must never be that the cascade ran: apply restored p and c lost its row.
    if (r.err === undefined) {
      expect(r.p).toEqual([1]);
      expect(r.c).toEqual([1]);
    } else {
      expect(r.err).toBeInstanceOf(ApplyRefusedError);
      expect(r.p).toEqual([1, 2]);
      expect(r.c).toEqual([1]);
    }
    expect(r.alterResult).toBe('done');
  });

  it('does not refuse a cascading key when the plan leaves the referenced columns alone', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.p (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
      await admin.query(`CREATE TABLE ${db}.c (id INT PRIMARY KEY, pid INT, FOREIGN KEY (pid) REFERENCES ${db}.p (id) ON DELETE CASCADE ON UPDATE CASCADE) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.p VALUES (1, 1)`);
      await admin.query(`INSERT INTO ${db}.c VALUES (1, 1)`);
      const before = await snapshotAll(env);
      const since = await env.cleanWindow();
      await admin.query(`UPDATE ${db}.p SET v = 2`);
      const { plan } = await findAndPlan(env, 'p', since);
      await plan.apply();
      expectSame(before, await snapshotAll(env));
    });
  });

  it('a RESTRICT child makes the statement fail and roll back', async () => {
    await withDb(uri, async (env) => {
      await withHooks(env, {}, async (undo) => {
        const s = await scenario(env, undo, ['CREATE TABLE $db.child (id INT PRIMARY KEY, b_id INT, FOREIGN KEY (b_id) REFERENCES $db.b (id) ON DELETE RESTRICT) ENGINE=InnoDB']);
        await env.admin.query(`INSERT INTO ${env.db}.child VALUES (1, 9)`);
        const snap = await snapshotAll(env);
        await expect(s.plan.apply()).rejects.toBeInstanceOf(ApplyFailedError);
        expectSame(snap, await snapshotAll(env));
      });
    });
  });
});
