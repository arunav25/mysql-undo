import { describe, expect, it } from 'vitest';
import { resolveConnection } from '../../../src/cli/connection.js';
import { parseCommandLine, UsageError } from '../../../src/cli/options.js';
import { fakeIo } from '../../helpers/cli.js';
import { parseUri } from '../../../src/args.js';
import { Redactor } from '../../../src/redact.js';

describe('command line', () => {
  it('parses the three commands', () => {
    expect(parseCommandLine(['--last', '10m', '--table', 'users', '--choose', '3,1'])).toMatchObject({ command: 'list', last: '10m', table: 'users', choose: [1, 3] });
    expect(parseCommandLine(['--last', '10m', '--choose', 'binlog.000001:5-9,2'])).toMatchObject({ choose: [2, 'binlog.000001:5-9'] });
    expect(parseCommandLine(['apply', 'p.json', '--yes', '--json'])).toMatchObject({ command: 'apply', planFile: 'p.json', yes: true, json: true });
    expect(parseCommandLine(['doctor', '--timeout', '5'])).toMatchObject({ command: 'doctor', timeoutMs: 5000 });
    expect(parseCommandLine(['--help'])).toEqual({ help: 'main' });
    expect(parseCommandLine(['apply', '-h'])).toEqual({ help: 'apply' });
    expect(parseCommandLine(['--version'])).toEqual({ version: true });
  });

  it.each([
    [['--last']], [['--last', '0m']], [['--last', '10']], [['--table', 'x']], [['--last', '10m', 'extra']], [['--last', '10m', '--port', '70000']],
    [['--last', '10m', '--choose', '0']], [['apply']], [['apply', 'a', 'b']], [['doctor', 'x']], [['--last', '10m', '--password', 'a', '--password-prompt']],
    [['--last', '10m', '--max-memory-mb', '0']], [['--last', '10m', '--unknown']], [['--last', '10m', '--choose', 'nofile:abc']],
  ])('usage error: %j', (args) => {
    expect(() => parseCommandLine(args)).toThrow(UsageError);
  });

  it('a usage error never echoes the value of a flag', () => {
    try {
      parseCommandLine(['--last', '10m', '--passwordd', 'sEcReT']);
    } catch (err) {
      expect((err as Error).message).not.toContain('sEcReT');
    }
  });
});

describe('connection', () => {
  it('flags win over the URL, special characters survive, and the scrubber hides every form', async () => {
    const pw = 'p@ss:w/rd#?%&';
    const f = fakeIo({ DATABASE_URL: `mysql://old:${encodeURIComponent('other')}@h1:3306/db1` });
    const r = await resolveConnection({ host: 'h2', port: 3307, user: 'u s', database: 'd b', password: pw }, f.io);
    expect(parseUri(r.uri)).toMatchObject({ host: 'h2', port: 3307, user: 'u s', password: pw, database: 'd b' });
    const redactor = new Redactor(r.uri);
    for (const form of [pw, encodeURIComponent(pw), r.uri, Buffer.from(pw).toString('base64'), `u s:${pw}`]) {
      expect(redactor.redact(`error near ${form} end`)).not.toContain(form);
    }
    expect(redactor.redact('connect failed for mysql://x:y@z/db')).not.toContain('y@z');
    expect(r.passwordFlagUsed).toBe(true);
  });

  it('needs DATABASE_URL or --host/--user, and never echoes a bad URL', async () => {
    await expect(resolveConnection({}, fakeIo({}).io)).rejects.toThrow('No connection given');
    const err = await resolveConnection({}, fakeIo({ DATABASE_URL: 'mysql://u:SeCrEt@host:notaport/db' }).io).catch((e: Error) => e);
    expect((err as Error).message).not.toContain('SeCrEt');
    await expect(resolveConnection({}, fakeIo({ DATABASE_URL: 'postgres://u@h/db' }).io)).rejects.toThrow('mysql://');
    await expect(resolveConnection({ host: 'h', user: 'u', passwordPrompt: true }, fakeIo({}).io)).rejects.toThrow('needs a terminal');
  });
});

describe('connection flags are used exactly or refused', () => {
  const io = () => fakeIo({ DATABASE_URL: 'mysql://u:pw@prod:3306/shop' }).io;

  it.each(['::1:3306:x', 'localhost:1', 'staging:3307', 'no such host', '', 'a/b', 'a@b', 'a?b', 'a#b', 'a%b', '[::1', '[host]', 'fe80::1%eth0'])('--host %j is refused', async (host) => {
    await expect(resolveConnection({ host }, io())).rejects.toThrow(UsageError);
  });

  it('a host with a port names --port in the hint', async () => {
    const err = (await resolveConnection({ host: 'staging:3307' }, io()).catch((e: unknown) => e)) as UsageError;
    expect(err.hint).toContain('--port 3307');
  });

  it('IPv6 literals work with and without brackets', async () => {
    for (const host of ['::1', '[::1]', '2001:db8::7']) {
      const r = await resolveConnection({ host }, io());
      expect(parseUri(r.uri).host).toBe(host.replace(/^\[|\]$/g, ''));
      expect(parseUri(r.uri)).toMatchObject({ user: 'u', password: 'pw', database: 'shop' });
    }
    expect(parseUri((await resolveConnection({ host: '::1', user: 'x' }, fakeIo({}).io)).uri).host).toBe('::1');
  });

  it.each(['user', 'database', 'password'] as const)('an empty --%s is refused', async (flag) => {
    await expect(resolveConnection({ [flag]: '' }, io())).rejects.toThrow(UsageError);
  });

  it('every part wins over the URL, with characters that need escaping', async () => {
    const odd = 'a/b?c#d@e%f g';
    const r = await resolveConnection({ host: 'h2', port: 3307, user: odd, database: odd, password: odd }, io());
    expect(parseUri(r.uri)).toMatchObject({ host: 'h2', port: 3307, user: odd, database: odd, password: odd });
  });
});
