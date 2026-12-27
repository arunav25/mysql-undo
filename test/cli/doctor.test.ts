import mysql from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import { jsonOf, runCli } from '../helpers/cli.js';
import { withDb, withUser, type Env } from '../helpers/sdk.js';
import { servers } from '../helpers/servers.js';

const PW = 'Dr!v3r:pw/9';

interface Check { id: string; status: string; fix?: string[]; note?: string; found: string }
const checks = (doc: Record<string, any>): Check[] => doc.result.checks as Check[]; // eslint-disable-line @typescript-eslint/no-explicit-any

async function createUser(env: Env, user: string): Promise<void> {
  await env.admin.query(`CREATE USER ?@'%' IDENTIFIED BY ?`, [user, PW]);
}
const dropUser = (env: Env, user: string) => env.admin.query(`DROP USER IF EXISTS ?@'%'`, [user]).catch(() => undefined);

async function doctorAs(env: Env, user: string, extra: string[] = []) {
  const r = await runCli(['doctor', '--json', '--allow-public-key-retrieval', ...extra], { env: { DATABASE_URL: withUser(env.dbUri, user, PW) } });
  return { r, doc: jsonOf(r) };
}

/** The GRANT statements in the fix lines of the failing checks. */
const grantsOf = (doc: Record<string, any>): string[] => // eslint-disable-line @typescript-eslint/no-explicit-any
  checks(doc).filter((c) => c.status === 'fail').flatMap((c) => c.fix ?? []).filter((l) => l.startsWith('GRANT'));

describe.each(servers)('MySQL $version: doctor on the real server', ({ uri }) => {
  it('an administrator passes: exit 0, one JSON document, every check named', async () => {
    await withDb(uri, async (env) => {
      await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
      const r = await runCli(['doctor', '--json'], { env: { DATABASE_URL: env.dbUri } });
      expect(r.code, r.out).toBe(0);
      const doc = jsonOf(r);
      expect(doc).toMatchObject({ ok: true, command: 'doctor', exitCode: 0 });
      const ids = checks(doc).map((c) => c.id);
      for (const id of ['log_bin', 'binlog_format', 'binlog_row_image', 'retention', 'priv_replication_client', 'priv_replication_slave', 'priv_select', 'priv_write']) expect(ids).toContain(id);
      expect(checks(doc).filter((c) => c.status === 'fail')).toEqual([]);
      const text = await runCli(['doctor'], { env: { DATABASE_URL: env.dbUri } });
      expect(text.code).toBe(0);
      expect(text.out).toContain('PASS  log_bin');
    });
  });

  it('missing privileges fail with the exact GRANT, exit 4', async () => {
    await withDb(uri, async (env) => {
      const user = `d_${Math.random().toString(16).slice(2, 10)}`;
      await createUser(env, user);
      try {
        await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
        await env.admin.query(`GRANT INSERT ON ${env.db}.* TO ?@'%'`, [user]);
        const { r, doc } = await doctorAs(env, user);
        expect(r.code).toBe(4);
        const failed = checks(doc).filter((c) => c.status === 'fail').map((c) => c.id).sort();
        expect(failed).toEqual(['priv_replication_client', 'priv_replication_slave', 'priv_select']);
        const g = grantsOf(doc);
        expect(g).toContain(`GRANT REPLICATION CLIENT ON *.* TO '${user}'@'%';`);
        expect(g).toContain(`GRANT REPLICATION SLAVE ON *.* TO '${user}'@'%';`);
        expect(g).toContain(`GRANT SELECT ON \`${env.db.replaceAll('_', '\\_')}\`.* TO '${user}'@'%';`);
        const text = await runCli(['doctor', '--allow-public-key-retrieval'], { env: { DATABASE_URL: withUser(env.dbUri, user, PW) } });
        expect(text.out).toContain('FAIL  priv_select');
        expect(text.out).toContain('Fix (run as an administrator');
        expect(text.out).not.toMatch(/IDENTIFIED|WITH GRANT OPTION/);
        expect(text.out + text.err).not.toContain(PW);
      } finally {
        await dropUser(env, user);
      }
    });
  });

  it('the printed GRANT, run as it is, makes doctor pass for that user', async () => {
    await withDb(uri, async (env) => {
      const plain = `d_${Math.random().toString(16).slice(2, 10)}`;
      const names = [plain, `q'${plain}`, `b\`${plain}`];
      for (const user of names) {
        await createUser(env, user);
        try {
          await env.admin.query(`CREATE TABLE IF NOT EXISTS ${env.db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
          await env.admin.query(`GRANT INSERT ON ${env.db}.* TO ?@'%'`, [user]);
          const first = await doctorAs(env, user);
          expect(first.r.code).toBe(4);
          const grants = grantsOf(first.doc);
          expect(grants.length).toBe(3);
          // As the administrator, with no change to the text. A plain connection runs it as the server reads it.
          const root = await mysql.createConnection({ uri: env.uri, multipleStatements: false });
          try {
            for (const g of grants) await root.query(g);
          } finally {
            await root.end();
          }
          const second = await doctorAs(env, user);
          expect(second.r.code, `${user}\n${JSON.stringify(checks(second.doc).filter((c) => c.status === 'fail'))}`).toBe(0);
          expect(checks(second.doc).filter((c) => c.status === 'fail')).toEqual([]);
        } finally {
          await dropUser(env, user);
        }
      }
    });
  });

  it('the schema in the GRANT is exact: a look-alike schema stays unreadable', async () => {
    await withDb(uri, async (env) => {
      const user = `d_${Math.random().toString(16).slice(2, 10)}`;
      await createUser(env, user);
      const lookalike = env.db.replace('_', 'X');
      try {
        await env.admin.query(`CREATE DATABASE IF NOT EXISTS \`${lookalike}\``);
        await env.admin.query(`CREATE TABLE \`${lookalike}\`.t (id INT PRIMARY KEY)`);
        await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
        await env.admin.query(`GRANT INSERT ON ${env.db}.* TO ?@'%'`, [user]);
        const first = await doctorAs(env, user);
        const select = grantsOf(first.doc).find((g) => g.startsWith('GRANT SELECT')) as string;
        await env.admin.query(select);
        const as = await mysql.createConnection({ uri: withUser(env.uri, user, PW), allowPublicKeyRetrieval: true } as never);
        try {
          await as.query(`SELECT 1 FROM ${env.db}.t LIMIT 0`);
          await expect(as.query(`SELECT 1 FROM \`${lookalike}\`.t LIMIT 0`)).rejects.toMatchObject({ errno: expect.any(Number) });
        } finally {
          await as.end();
        }
      } finally {
        await env.admin.query(`DROP DATABASE IF EXISTS \`${lookalike}\``);
        await dropUser(env, user);
      }
    });
  });

  it('an account name that cannot be quoted safely gets no statement, and says so', async () => {
    await withDb(uri, async (env) => {
      const user = `d\\${Math.random().toString(16).slice(2, 8)}`;
      await createUser(env, user);
      try {
        await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
        await env.admin.query(`GRANT INSERT ON ${env.db}.* TO ?@'%'`, [user]);
        const { r, doc } = await doctorAs(env, user);
        expect(r.code).toBe(4);
        expect(grantsOf(doc)).toEqual([]);
        expect(checks(doc).find((c) => c.id === 'priv_select')?.note).toContain('cannot be quoted safely');
      } finally {
        await dropUser(env, user);
      }
    });
  });

  it('SELECT on one of two tables is "not proven", not a pass and not a failure', async () => {
    await withDb(uri, async (env) => {
      const user = `d_${Math.random().toString(16).slice(2, 10)}`;
      await createUser(env, user);
      try {
        await env.admin.query(`CREATE TABLE ${env.db}.a (id INT PRIMARY KEY) ENGINE=InnoDB`);
        await env.admin.query(`CREATE TABLE ${env.db}.b (id INT PRIMARY KEY) ENGINE=InnoDB`);
        await env.admin.query(`GRANT SELECT ON ${env.db}.a TO ?@'%'`, [user]);
        await env.admin.query(`GRANT INSERT ON ${env.db}.b TO ?@'%'`, [user]);
        const { doc } = await doctorAs(env, user);
        expect(checks(doc).find((c) => c.id === 'priv_select')?.status).toBe('unknown');
      } finally {
        await dropUser(env, user);
      }
    });
  });
});
