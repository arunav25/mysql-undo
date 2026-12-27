import { spawn } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { UndoError } from '../../src/errors.js';
import { createUndo } from '../../src/index.js';
import { createUndoWithHooks } from '../../src/undo.js';
import type { BinlogReader } from '../../src/reader/types.js';
import { servers } from '../helpers/servers.js';
import { makeUser, withDatabase, withDb, withUser } from '../helpers/sdk.js';

const PASSWORD = 'p@ss:w/rd%#1';

function secretsIn(text: string, password: string, uri: string): string[] {
  const secrets = [password, encodeURIComponent(password), encodeURI(password), Buffer.from(password).toString('base64'), uri];
  return secrets.filter((s) => text.includes(s));
}

function everyForm(err: unknown): string {
  const e = err as Error & { cause?: unknown };
  return [String(err), e.message, e.stack ?? '', JSON.stringify(err), inspect(err, { depth: 6 }), inspect(e.cause, { depth: 6 }), String((e.cause as Error | undefined)?.stack)].join('\n');
}

function capture<T>(fn: () => Promise<T>): Promise<{ out: string }> {
  const chunks: string[] = [];
  const o = process.stdout.write.bind(process.stdout);
  const e = process.stderr.write.bind(process.stderr);
  const hook = (chunk: unknown) => {
    chunks.push(String(chunk));
    return true;
  };
  process.stdout.write = hook as never;
  process.stderr.write = hook as never;
  return fn()
    .catch(() => undefined)
    .then(() => ({ out: chunks.join('') }))
    .finally(() => {
      process.stdout.write = o;
      process.stderr.write = e;
    });
}

describe.each(servers)('MySQL $version: credentials never leak', ({ uri }) => {
  it('hides the password and the URI in every error path', async () => {
    await withDb(uri, async (env) => {
      await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
      const user = await makeUser(env, [`SELECT ON ${env.db}.*`], PASSWORD);
      const noPrivs = await makeUser(env, [], PASSWORD);
      const parts = new URL(uri);
      const wrongPw = withUser(env.dbUri, parts.username, `${PASSWORD}-wrong`);
      const badHost = `mysql://${parts.username}:${encodeURIComponent(PASSWORD)}@127.0.0.1:1/db`;
      const leakyReader: BinlogReader = {
        probeFileStart: async () => {
          throw new Error(`driver failed for ${user.uri} password=${PASSWORD} b64=${Buffer.from(PASSWORD).toString('base64')}`);
        },
        stream: async () => undefined,
      };
      const cases: Array<{ name: string; uri: string; make: (u: string) => ReturnType<typeof createUndo> }> = [
        { name: 'wrong password', uri: wrongPw, make: (u) => createUndo({ uri: u }) },
        { name: 'bad host', uri: badHost, make: (u) => createUndo({ uri: u }) },
        { name: 'missing privilege', uri: noPrivs.uri, make: (u) => createUndo({ uri: u, allowPublicKeyRetrieval: true }) },
        { name: 'failing reader', uri: user.uri, make: (u) => createUndoWithHooks({ uri: u, allowPublicKeyRetrieval: true }, { makeReader: () => leakyReader }) },
      ];
      const logged = await capture(async () => {
        for (const c of cases) {
          const undo = c.make(c.uri);
          const err = await undo.find({ table: `${env.db}.t`, since: '1m' }).catch((e: unknown) => e);
          await undo.close();
          expect(err, c.name).toBeInstanceOf(UndoError);
          expect(secretsIn(everyForm(err), PASSWORD, c.uri), c.name).toEqual([]);
        }
        // a bad argument must not echo the uri either
        expect(() => createUndo({ uri: `ftp://x:${PASSWORD}@h/db` })).toThrow();
      });
      expect(secretsIn(logged.out, PASSWORD, env.dbUri)).toEqual([]);
      for (const c of cases) expect(secretsIn(logged.out, PASSWORD, c.uri)).toEqual([]);
      try {
        createUndo({ uri: `ftp://x:${PASSWORD}@h/db` });
      } catch (e) {
        expect(secretsIn(everyForm(e), PASSWORD, `ftp://x:${PASSWORD}@h/db`)).toEqual([]);
      }
      await user.drop();
      await noPrivs.drop();
    });
  });

  it('a failing find in a child process prints no secret to stdout or stderr', async () => {
    const parts = new URL(uri);
    const bad = withDatabase(withUser(uri, parts.username, PASSWORD), 'db');
    const result = await new Promise<{ code: number | null; out: string; err: string }>((resolve) => {
      const child = spawn(process.execPath, ['--import', 'tsx', 'test/sdk/child/find-fail.ts'], { env: { ...process.env, CHILD_URI: bad }, stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.stderr.on('data', (d: Buffer) => (err += d.toString()));
      child.on('close', (code) => resolve({ code, out, err }));
    });
    expect(result.out).toContain('caught AuthError');
    expect(secretsIn(`${result.out}\n${result.err}`, PASSWORD, bad)).toEqual([]);
  });
});

describe('source', () => {
  it('writes no logs of its own', () => {
    const walk = (d: string): string[] => readdirSync(d).flatMap((f) => (statSync(join(d, f)).isDirectory() ? walk(join(d, f)) : [join(d, f)]));
    // The SDK never logs. The CLI writes output in one place only: src/cli/io.ts, which filters control characters.
    for (const f of walk('src').filter((x) => x !== join('src', 'cli', 'io.ts'))) {
      const text = readFileSync(f, 'utf8');
      expect(text, f).not.toMatch(/console\.|process\.std(out|err)/);
    }
  });
});
