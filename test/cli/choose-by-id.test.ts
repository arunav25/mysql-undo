import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { fresh, list } from '../helpers/cli-scenario.js';
import { jsonOf, tempDir } from '../helpers/cli.js';
import { sleep, withDb } from '../helpers/sdk.js';
import { servers } from '../helpers/servers.js';

describe.each(servers)('MySQL $version: --choose by id', ({ uri }) => {
  it('an id never picks another transaction: it left the window, or it is the one that was seen', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const { admin, db } = env;
        await admin.query(`CREATE TABLE ${db}.s (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
        await admin.query(`INSERT INTO ${db}.s VALUES (1, 1), (2, 2)`);
        await fresh(env);
        await admin.query(`UPDATE ${db}.s SET v = 100 WHERE id = 1`); // A: leaves the window first
        await sleep(7000);
        await admin.query(`UPDATE ${db}.s SET v = 200 WHERE id = 2`); // B
        const args = ['--last', '12s', '--table', 's'];

        const first = jsonOf(await list(env, [...args, '--json'], tmp.dir));
        const updates = (first.result.transactions as Array<{ id: string; counts: Array<{ update: number }> }>).filter((t) => t.counts.some((c) => c.update > 0));
        const ids = updates.map((t) => t.id);
        expect(ids).toHaveLength(2);
        const text = await list(env, args, tmp.dir);
        for (const id of ids) expect(text.out).toContain(`id ${id}`);
        expect(text.err).toContain('Choose by id');

        await sleep(6000); // A is now older than the window, B is not
        const gone = await list(env, [...args, '--choose', ids[0] as string, '--json'], tmp.dir);
        expect(gone.code, gone.err).toBe(3);
        expect(jsonOf(gone).error.message).toContain('not in this window');
        expect(() => readFileSync(join(tmp.dir, 'undo.sql'))).toThrow();

        // The number 1 now means B. The id of B still means B.
        const ok = jsonOf(await list(env, [...args, '--choose', ids[1] as string, '--json'], tmp.dir));
        expect(ok.exitCode).toBe(0);
        expect(ok.result.chosen).toHaveLength(1);
        expect(ok.result.chosen[0]).toMatchObject({ id: ids[1], counts: [{ table: 's', update: 1 }] });
        expect(ok.result.chosen[0].time).toEqual(expect.any(String));
        const sql = readFileSync(join(tmp.dir, 'undo.sql'), 'utf8');
        expect(sql).toContain('200'); // B's after-image is what the undo checks
        expect(sql).not.toContain('100');
      });
    } finally {
      tmp.done();
    }
  }, 120_000);

  it('text output names the chosen transactions, and several ids can be chosen', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const { admin, db } = env;
        await admin.query(`CREATE TABLE ${db}.s (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
        await admin.query(`INSERT INTO ${db}.s VALUES (1, 1), (2, 2)`);
        await fresh(env);
        await admin.query(`UPDATE ${db}.s SET v = 10 WHERE id = 1`);
        await admin.query(`UPDATE ${db}.s SET v = 20 WHERE id = 2`);
        const args = ['--last', '20s', '--table', 's'];
        const doc = jsonOf(await list(env, [...args, '--json'], tmp.dir));
        const ids = (doc.result.transactions as Array<{ id: string }>).map((t) => t.id);
        const r = await list(env, [...args, '--choose', ids.join(',')], tmp.dir);
        expect(r.code, r.err).toBe(0);
        expect(r.out).toContain('Chosen:');
        for (const id of ids) expect(r.out).toContain(id);
      });
    } finally {
      tmp.done();
    }
  }, 120_000);

  it('an unknown id and a malformed choice are usage errors', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        await env.admin.query(`CREATE TABLE ${env.db}.s (id INT PRIMARY KEY, v INT) ENGINE=InnoDB`);
        await env.admin.query(`INSERT INTO ${env.db}.s VALUES (1, 1)`);
        await fresh(env);
        await env.admin.query(`UPDATE ${env.db}.s SET v = 2`);
        for (const choice of ['binlog.000001:1-2', '1,x', 'a:b']) {
          const r = await list(env, ['--last', '20s', '--table', 's', '--choose', choice], tmp.dir);
          expect(r.code, `${choice}: ${r.err}`).toBe(3);
        }
      });
    } finally {
      tmp.done();
    }
  }, 120_000);
});
