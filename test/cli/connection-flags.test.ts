import { describe, expect, it } from 'vitest';
import { jsonOf, runCli } from '../helpers/cli.js';
import { withDb } from '../helpers/sdk.js';
import { servers } from '../helpers/servers.js';

// A connection flag is used exactly or refused before any connection. It never falls back to DATABASE_URL or to a default.
describe.each(servers)('MySQL $version: connection flags', ({ uri }) => {
  it.each([
    ['localhost:1', '--port 1'],
    ['staging:3307', '--port 3307'],
    ['no such host', undefined],
    ['', undefined],
    ['staging/x', undefined],
    ['user@host', undefined],
    ['host?x', undefined],
    ['host#x', undefined],
    ['ho%20st', undefined],
    ['[::1', undefined],
    ['[host]', undefined],
    ['::1:3306:x', undefined],
  ])('--host %j is a usage error and the URL host is not used', async (host, hint) => {
    await withDb(uri, async (env) => {
      for (const withUrl of [true, false]) {
        const r = await runCli(['doctor', '--host', host, '--user', 'root', '--json'], { env: withUrl ? { DATABASE_URL: env.dbUri } : {} });
        expect(r.code, `${host} ${r.err}`).toBe(3);
        expect(jsonOf(r).error.code).toBe('USAGE');
        if (hint) expect(r.err).toContain(hint);
      }
    });
  });

  it.each([['--user'], ['--database'], ['--password']])('an empty %s is a usage error', async (flag) => {
    await withDb(uri, async (env) => {
      const r = await runCli(['doctor', flag, ''], { env: { DATABASE_URL: env.dbUri } });
      expect(r.code, r.err).toBe(3);
    });
  });

  it('IPv6 literals are accepted with and without brackets: the run gets as far as connecting', async () => {
    await withDb(uri, async (env) => {
      for (const host of ['::1', '[::1]']) {
        // Port 1 is closed: a connection error (4) proves the host was accepted and used.
        const r = await runCli(['doctor', '--host', host, '--port', '1'], { env: { DATABASE_URL: env.dbUri } });
        expect(r.code, `${host} ${r.err}`).toBe(4);
      }
    });
  });

  it('--host, --port, --user and --database each win over the URL', async () => {
    await withDb(uri, async (env) => {
      const real = new URL(env.dbUri);
      const good = { host: real.hostname, port: real.port, user: decodeURIComponent(real.username), db: env.db };
      const url = (o: Partial<{ host: string; port: string; user: string; db: string }>) => {
        const p = { ...good, ...o };
        return `mysql://${p.user}:${real.password}@${p.host}:${p.port}/${p.db}`;
      };
      const cases: Array<[string, string, string[]]> = [
        ['host', url({ host: 'no-such-host.invalid' }), ['--host', good.host]],
        ['port', url({ port: '1' }), ['--port', good.port]],
        ['user', url({ user: 'nobody' }), ['--user', good.user]],
        ['database', url({ db: 'not_a_database' }), ['--database', good.db]],
      ];
      for (const [name, databaseUrl, flags] of cases) {
        const without = await runCli(['doctor', '--json'], { env: { DATABASE_URL: databaseUrl } });
        expect(without.code, `${name} without the flag must fail`).not.toBe(0);
        const r = await runCli(['doctor', ...flags, '--json'], { env: { DATABASE_URL: databaseUrl } });
        expect(r.code, `${name}: ${r.err}`).toBe(0);
        if (name === 'database') expect(jsonOf(r).result.schema).toBe(env.db);
      }
    });
  });
});
