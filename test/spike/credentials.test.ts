import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { openSession, parseUri } from '../../spike/reader/connection.js';
import { scanRange } from '../../spike/reader/zongji-reader.js';
import { OUTPUT_DIR } from '../../spike/precision/evidence.js';

const START = { file: 'binlog.000001', position: 4 };
const END = { file: 'binlog.000001', position: 5 };

function everyForm(err: unknown): string {
  const e = err as Error;
  return [String(err), e.message, e.stack ?? '', JSON.stringify(err, Object.getOwnPropertyNames(err)), JSON.stringify(err)].join('\n');
}

function expectNoSecrets(text: string, uri: string, password: string) {
  expect(text).not.toContain(password);
  expect(text).not.toContain(encodeURIComponent(password));
  expect(text).not.toContain(uri);
  expect(text).not.toMatch(/mysql:\/\/[^\s]*@/);
}

function runChild(uri: string): Promise<{ code: number | null; out: string; err: string }> {
  return new Promise((resolve) => {
    const child = spawn(
      process.execPath,
      ['--import', 'tsx', 'spike/cli/read-range.ts', '--db', 'x', '--start-file', START.file, '--start-pos', '4', '--end-file', END.file, '--end-pos', '5', '--timeout-ms', '8000'],
      { env: { ...process.env, SPIKE_DATABASE_URL: uri }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const killer = setTimeout(() => child.kill('SIGKILL'), 30_000);
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('close', (code) => {
      clearTimeout(killer);
      resolve({ code, out, err });
    });
  });
}

describe.each(servers)('MySQL $version: credentials never leak', ({ uri }) => {
  const parts = parseUri(uri);
  const badPassword = `wrong-${randomBytes(6).toString('hex')}!@#`;
  const withPassword = `mysql://${parts.user}:${encodeURIComponent(badPassword)}@${parts.host}:${parts.port}`;
  const unreachable = `mysql://${parts.user}:${encodeURIComponent(badPassword)}@${parts.host}:1`;

  for (const [name, target] of [
    ['wrong password', withPassword],
    ['unreachable port', unreachable],
  ] as const) {
    it(`${name}: in-process errors hold no password and no URI`, async () => {
      const readerErr = await scanRange({ uri: target, start: START, end: END, profile: 'strict', timeoutMs: 8000, onChange: () => undefined }).then(
        () => null,
        (e: unknown) => e,
      );
      expect(readerErr).toBeTruthy();
      expectNoSecrets(everyForm(readerErr), target, badPassword);

      const sessionErr = await openSession(target).then(
        (c) => c.end().then(() => null),
        (e: unknown) => e,
      );
      expect(sessionErr).toBeTruthy();
      expectNoSecrets(everyForm(sessionErr), target, badPassword);
    }, 30_000);

    it(`${name}: a child process prints neither on stdout nor on stderr`, async () => {
      const { code, out, err } = await runChild(target);
      expect(code).not.toBe(0);
      expectNoSecrets(`${out}\n${err}`, target, badPassword);
      expect(err.length).toBeGreaterThan(0);
    }, 40_000);
  }

  it('evidence files hold no password and no connection URI', () => {
    for (const file of readdirSync(OUTPUT_DIR)) {
      const text = readFileSync(join(OUTPUT_DIR, file), 'utf8');
      expect(text, file).not.toContain(parts.password);
      expect(text, file).not.toContain(uri);
      expect(text, file).not.toMatch(/mysql:\/\/[^\s"]*@/);
    }
  });
});
