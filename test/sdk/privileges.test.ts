import { describe, expect, it } from 'vitest';
import { PrivilegeError, TableNotVisibleError, AuthError } from '../../src/errors.js';
import { createUndo } from '../../src/index.js';
import { servers } from '../helpers/servers.js';
import { makeUser, withDb } from '../helpers/sdk.js';

describe.each(servers)('MySQL $version: privileges', ({ uri }) => {
  async function run(grants: (db: string) => string[], withOther = false) {
    return withDb(uri, async (env) => {
      await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
      if (withOther) await env.admin.query(`CREATE TABLE ${env.db}.other (id INT)`);
      const since = await env.cleanWindow();
      await env.admin.query(`INSERT INTO ${env.db}.t VALUES (1)`);
      const u = await makeUser(env, grants(env.db));
      const undo = createUndo({ uri: u.uri, allowPublicKeyRetrieval: true });
      try {
        return await undo.find({ table: 't', since }).then(
          (r) => ({ ok: r }) as const,
          (e: unknown) => ({ err: e }) as const,
        );
      } finally {
        await undo.close();
        await u.drop();
      }
    });
  }

  it('names REPLICATION CLIENT when it is missing', async () => {
    const r = await run((db) => [`REPLICATION SLAVE ON *.*`, `SELECT ON ${db}.*`]);
    expect((r as { err: PrivilegeError }).err).toBeInstanceOf(PrivilegeError);
    expect((r as { err: PrivilegeError }).err.grant).toBe('REPLICATION CLIENT');
  });

  it('names REPLICATION SLAVE when it is missing', async () => {
    const r = await run((db) => [`REPLICATION CLIENT ON *.*`, `SELECT ON ${db}.*`]);
    expect((r as { err: PrivilegeError }).err).toBeInstanceOf(PrivilegeError);
    expect((r as { err: PrivilegeError }).err.grant).toBe('REPLICATION SLAVE');
  });

  it('names SELECT when the user cannot use the database at all', async () => {
    const r = await run(() => [`REPLICATION SLAVE, REPLICATION CLIENT ON *.*`]);
    expect((r as { err: PrivilegeError }).err).toBeInstanceOf(PrivilegeError);
    expect((r as { err: PrivilegeError }).err.grant).toBe('SELECT');
  });

  it('asks for SELECT on the table when only another table is visible', async () => {
    const r = await run((db) => [`REPLICATION SLAVE, REPLICATION CLIENT ON *.*`, `SELECT ON ${db}.other`], true);
    const err = (r as { err: TableNotVisibleError }).err;
    expect(err).toBeInstanceOf(TableNotVisibleError);
    expect(err.hint).toMatch(/GRANT SELECT ON `sdk_[0-9a-f]+`\.`t`/);
  });

  it('works for a user that can only read: REPLICATION SLAVE, REPLICATION CLIENT and SELECT', async () => {
    const r = await run((db) => [`REPLICATION SLAVE, REPLICATION CLIENT ON *.*`, `SELECT ON ${db}.*`]);
    const ok = (r as { ok: { transactions: unknown[] } }).ok;
    expect(ok.transactions).toHaveLength(1);
  });

  it('gives a typed, secret-free error for caching_sha2_password without TLS', async () => {
    await withDb(uri, async (env) => {
      const u = await makeUser(env, [`SELECT ON ${env.db}.*`]);
      const undo = createUndo({ uri: u.uri });
      try {
        const err = await undo.find({ table: 't', since: '1m' }).catch((e: unknown) => e);
        expect(err).toBeInstanceOf(AuthError);
        expect(JSON.stringify([String((err as Error).message), (err as Error).stack])).not.toContain(u.password);
        expect((err as AuthError).hint).toMatch(/tls|allowPublicKeyRetrieval/);
      } finally {
        await undo.close();
        await u.drop();
      }
    });
  });
});
