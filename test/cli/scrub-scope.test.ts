import { describe, expect, it } from 'vitest';
import { fresh } from '../helpers/cli-scenario.js';
import { jsonOf, runCli, tempDir } from '../helpers/cli.js';
import { makeUser, withDb } from '../helpers/sdk.js';
import { servers } from '../helpers/servers.js';

// A short or common password must not damage names, keys, codes or row values. It must still never be printed by us.
describe.each(servers)('MySQL $version: a short password', ({ uri }) => {
  it.each([['t', 's'], ['orders', 'orders'], ['root', 'root_rows']])('password %j with table %j: JSON stays intact, and apply works', async (password, table) => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const { admin, db } = env;
        await admin.query(`CREATE TABLE ${db}.${table} (id INT PRIMARY KEY, name VARCHAR(40), v INT) ENGINE=InnoDB`);
        await admin.query(`INSERT INTO ${db}.${table} VALUES (1, 'the ${password} row', 1)`);
        const user = await makeUser(env, ['REPLICATION SLAVE, REPLICATION CLIENT ON *.*', `SELECT, INSERT, UPDATE, DELETE ON ${db}.*`], password);
        try {
          await fresh(env);
          await admin.query(`UPDATE ${db}.${table} SET v = 2`);
          const e = { DATABASE_URL: user.uri };
          const base = ['--last', '20s', '--table', table, '--allow-public-key-retrieval'];
          const doc = jsonOf(await runCli([...base, '--json'], { cwd: tmp.dir, env: e }));
          expect(Object.keys(doc).sort()).toEqual(['command', 'exitCode', 'ok', 'result', 'warnings']);
          expect(Object.keys(doc.result).sort()).toEqual(['chosen', 'complete', 'files', 'refusedTables', 'transactions', 'window', 'withheld']);
          const tx = (doc.result.transactions as Array<{ counts: Array<{ update: number }> }>).find((t) => t.counts.some((c) => c.update > 0)) as unknown as { id: string; counts: Array<Record<string, unknown>>; sample: Array<Record<string, unknown>> };
          expect(tx.counts[0]).toMatchObject({ table, update: 1 });
          expect(JSON.stringify(tx.sample)).toContain(`the ${password} row`);
          expect(tx.sample[0]).toMatchObject({ table, op: 'update' });

          const made = await runCli([...base, '--choose', tx.id, '--json'], { cwd: tmp.dir, env: e });
          expect(made.code, made.err).toBe(0);
          expect(jsonOf(made).result.files).toEqual({ sql: 'undo.sql', plan: 'undo.plan.json', mode: '0600' });
          const applied = await runCli(['apply', 'undo.plan.json', '--yes', '--allow-public-key-retrieval', '--json'], { cwd: tmp.dir, env: e });
          expect(applied.code, applied.err).toBe(0);
          expect(jsonOf(applied).command).toBe('apply');

          // Text mode shows the real table name too.
          expect((await runCli([...base], { cwd: tmp.dir, env: e })).out).toContain(`${db}.${table}`);
        } finally {
          await user.drop();
        }
      });
    } finally {
      tmp.done();
    }
  }, 120_000);
});
