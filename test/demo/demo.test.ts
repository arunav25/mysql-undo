import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import mysql from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import { assertTestServer, DemoGuardError } from '../../scripts/demo-guard.js';
import { normalizeDemoOutput } from '../../scripts/demo-normalize.js';
import { servers } from '../helpers/servers.js';

interface Run {
  code: number | null;
  out: string;
  err: string;
}

/** Starts the demo as its own process. Its environment is only what is given here. */
function startDemo(extra: Record<string, string>): { done: Promise<Run>; stdout: () => string } {
  const env: Record<string, string> = { PATH: process.env.PATH ?? '', HOME: process.env.HOME ?? '/tmp', DEMO_PACE: '0', DEMO_PRINT_TMP: '1', ...extra };
  for (const k of ['TEST_MYSQL_80', 'TEST_MYSQL_84', 'TEST_MYSQL_84_FULL']) if (process.env[k]) env[k] = process.env[k];
  const child = spawn(process.execPath, ['--import', 'tsx', 'scripts/demo.ts'], { env, stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', (d: Buffer) => (out += d.toString('utf8')));
  child.stderr.on('data', (d: Buffer) => (err += d.toString('utf8')));
  const done = new Promise<Run>((res, rej) => {
    child.on('error', rej);
    child.on('close', (code) => res({ code, out, err }));
  });
  return { done, stdout: () => out };
}

const demo = (extra: Record<string, string> = {}) => startDemo(extra).done;
const tmpOf = (r: Run) => /^DEMO_TMP=(.+)$/m.exec(r.out)?.[1];

async function demoDatabases(uri: string): Promise<string[]> {
  const c = await mysql.createConnection(uri);
  try {
    const [rows] = await c.query<mysql.RowDataPacket[]>(`SHOW DATABASES LIKE 'mysql\\_undo\\_demo'`);
    return rows.map((r) => String(Object.values(r)[0]));
  } finally {
    await c.end();
  }
}

function expectClean(r: Run, uri: string) {
  const password = new URL(uri).password;
  for (const text of [r.out, r.err]) {
    expect(text).not.toContain(password);
    expect(text).not.toContain('mysql://');
  }
  const tmp = tmpOf(r);
  expect(tmp).toBeDefined();
  expect(existsSync(tmp as string)).toBe(false);
}

describe('demo guard', () => {
  it('accepts only the exact test servers', () => {
    for (const s of servers) expect(assertTestServer(s.uri).version).toBe(s.version);
    const bad = [
      'mysql://root:x@127.0.0.1@evil:33084',
      'mysql://root:x@evil#@127.0.0.1:33084',
      'mysql://root:x@[::1]:33084',
      'mysql://root:x@localhost:33084',
      'mysql://root:x@127.0.0.1:3306',
      'mysql://root:x@127.0.0.1:33085', // the full-metadata server is not a demo target
      'mysql://root:x@127.0.0.1:33084x',
      'mysql://root:x@127.0.0.1',
      'mysql://root:x@203.0.113.1:3306',
      'http://127.0.0.1:33084',
      'not a url',
    ];
    for (const uri of bad) {
      let message = '';
      try {
        assertTestServer(uri);
      } catch (e) {
        expect(e).toBeInstanceOf(DemoGuardError);
        message = (e as Error).message;
      }
      expect(message, uri).not.toBe('');
      expect(message, uri).not.toContain('root:x');
      expect(message, uri).not.toContain('local-test-only');
    }
  });
});

describe('demo normaliser', () => {
  it('hides what changes between runs and keeps data', () => {
    const a = `id binlog.009396:832645-833312 at 2026-12-27T14:05:29.000Z (12ms) 14:05:30 /tmp/undo-demo-Ab12Cd/undo.sql mysql-undo-84:3306 balance='0.00' 5 update`;
    const b = `id binlog.000007:99-120 at 2027-01-01T01:02:03.456Z (903ms) 01:02:03 /var/tmp/undo-demo-Zz98Yy/undo.sql mysql-undo-84:3306 balance='0.00' 5 update`;
    expect(normalizeDemoOutput(a)).toBe(normalizeDemoOutput(b));
    expect(normalizeDemoOutput(a)).toContain("balance='0.00' 5 update");
    expect(normalizeDemoOutput(a)).toContain('mysql-undo-84:<PORT>');
    expect(normalizeDemoOutput(a)).not.toBe(normalizeDemoOutput(a.replace("'0.00'", "'0.01'")));
    expect(normalizeDemoOutput(a)).not.toBe(normalizeDemoOutput(a.replace('5 update', '4 update')));
  });
});

describe('demo', () => {
  it('runs twice in a row on each server with the same output, and leaves nothing behind', async () => {
    // The two servers have their own logs, so they can run at the same time. The two runs on one server cannot.
    await Promise.all(
      servers.map(async (s) => {
        const env = { DEMO_SERVER: s.version, DATABASE_URL: 'mysql://root:x@203.0.113.1:3306/other' }; // the variable must be ignored
        const first = startDemo(env);
        let second: Run | undefined;
        if (s.version === '8.4') {
          // While the first run holds the lock, a second one stops and touches nothing.
          for (let i = 0; i < 200 && !first.stdout().includes('1. A table'); i++) await new Promise((r) => setTimeout(r, 100));
          second = await demo(env);
          expect(second.code).toBe(2);
          expect(second.err).toContain('another demo is running');
          expectClean(second, s.uri);
        }
        const r1 = await first.done;
        expect(r1.err, r1.err).toBe('');
        expect(r1.code).toBe(0);
        const r2 = await demo(env);
        expect(r2.err, r2.err).toBe('');
        expect(r2.code).toBe(0);
        for (const r of [r1, r2]) {
          expect(r.out).toContain('Chosen: 1 transaction, 5 rows updated.');
          expect(r.out).toContain('Applied. 0 insert, 5 update, 0 delete, committed in one transaction.');
          expect(r.out).toContain('every value and the table checksum match the snapshot');
          expectClean(r, s.uri);
        }
        expect(normalizeDemoOutput(r2.out)).toBe(normalizeDemoOutput(r1.out));
        expect(await demoDatabases(s.uri)).toEqual([]);
      }),
    );
  }, 180_000);

  it('exits non-zero when the restored table differs from its snapshot, and still cleans up', async () => {
    const s = servers[1];
    const r = await demo({ DEMO_SERVER: s.version, DEMO_FAULT: 'compare' });
    expect(r.code).toBe(1);
    expect(r.err).toContain('table differs from its snapshot after undo');
    expectClean(r, s.uri);
    expect(await demoDatabases(s.uri)).toEqual([]);
  }, 90_000);

  it('exits 4 without the password when the server cannot be reached', async () => {
    const s = servers[1];
    const r = await demo({ DEMO_SERVER: s.version, DEMO_FAULT: 'unreachable' });
    expect(r.code).toBe(4);
    expect(r.err).toContain('cannot reach');
    expectClean(r, s.uri);
  });

  it('refuses to touch a database that holds a table that is not the demo table', async () => {
    const s = servers[1];
    const admin = await mysql.createConnection(s.uri);
    try {
      for (const table of ['users', 'other']) {
        await admin.query('DROP DATABASE IF EXISTS mysql_undo_demo');
        await admin.query('CREATE DATABASE mysql_undo_demo');
        await admin.query(`CREATE TABLE mysql_undo_demo.${table} (id INT PRIMARY KEY, v VARCHAR(10))`);
        await admin.query(`INSERT INTO mysql_undo_demo.${table} VALUES (1, 'keep'), (2, 'me')`);
        const r = await demo({ DEMO_SERVER: s.version });
        expect(r.code, r.err).toBe(2);
        expect(r.err).toContain('not touching it');
        const [rows] = await admin.query<mysql.RowDataPacket[]>(`SELECT id, v FROM mysql_undo_demo.${table} ORDER BY id`);
        expect(rows.map((x) => [x.id, x.v])).toEqual([[1, 'keep'], [2, 'me']]);
        await admin.query('DROP DATABASE mysql_undo_demo');
      }
    } finally {
      await admin.query('DROP DATABASE IF EXISTS mysql_undo_demo').catch(() => undefined);
      await admin.end();
    }
  }, 60_000);

  it('refuses a bad DEMO_SERVER before it connects', async () => {
    const r = await demo({ DEMO_SERVER: '9.9' });
    expect(r.code).toBe(3);
    expect(r.err).toContain('DEMO_SERVER must be 8.0 or 8.4');
  });
});
