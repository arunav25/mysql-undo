// A repeatable demo: damage a table with a bad UPDATE, then undo it with the command line.
// Run it with `npm run demo`. It only talks to the throwaway test servers.
import { spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import mysql from 'mysql2/promise';
import { diffSnapshots, snapshotTable } from '../test/helpers/snapshot.js';
import { ALLOWED, assertTestServer, DemoGuardError, type AllowedServer } from './demo-guard.js';

const DB = 'mysql_undo_demo';
const LOCK = 'mysql_undo_demo_lock';
const MARKER = 'mysql-undo demo table';
const BIN = resolve('dist/cli/bin.js');
// The table is created, then the demo waits, so the setup is outside the window. Every CLI call uses WINDOW.
// Seed at S, first CLI call after S + QUIET_GAP: the cutoff is then about S + 1 or later, and the change stays inside.
const QUIET_GAP_MS = 12_000;
const WINDOW = '10s';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const say = (line = '') => process.stdout.write(`${line}\n`);

class DemoExit extends Error {
  constructor(readonly code: number, message: string) {
    super(message);
  }
}

interface DemoEnv {
  server: AllowedServer;
  pace: number;
  fault: string | undefined;
  printTmp: boolean;
}

function readEnv(env: NodeJS.ProcessEnv): DemoEnv {
  const version = env.DEMO_SERVER ?? '8.4';
  const server = ALLOWED.find((s) => s.version === version);
  if (!server) throw new DemoExit(3, 'demo: DEMO_SERVER must be 8.0 or 8.4');
  const pace = env.DEMO_PACE === undefined ? 700 : Number(env.DEMO_PACE);
  if (!Number.isFinite(pace) || pace < 0) throw new DemoExit(3, 'demo: DEMO_PACE must be a number of milliseconds');
  const fault = env.DEMO_FAULT;
  if (fault !== undefined && fault !== 'compare' && fault !== 'unreachable') throw new DemoExit(3, 'demo: DEMO_FAULT must be compare or unreachable');
  return { server, pace, fault, printTmp: env.DEMO_PRINT_TMP === '1' };
}

function schemaUri(server: AllowedServer): string {
  const u = new URL(server.uri);
  u.pathname = `/${DB}`;
  return u.toString();
}

/** Removes the password and the URI from text before it is shown. */
function scrub(text: string, server: AllowedServer): string {
  const u = new URL(server.uri);
  let out = text.split(server.uri).join('<redacted>').split(schemaUri(server)).join('<redacted>');
  if (u.password) out = out.split(u.password).join('<redacted>');
  return out;
}

interface CliRun {
  code: number;
  out: string;
  err: string;
}

function runCli(args: string[], server: AllowedServer, home: string): Promise<CliRun> {
  return new Promise((res, rej) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: home,
      env: { PATH: process.env.PATH ?? '', HOME: home, DATABASE_URL: schemaUri(server) },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', rej);
    child.on('close', (code) => res({ code: code ?? 1, out: Buffer.concat(out).toString('utf8'), err: Buffer.concat(err).toString('utf8') }));
  });
}

async function main(): Promise<number> {
  const env = readEnv(process.env);
  const { server } = env;
  assertTestServer(server.uri); // before any socket opens
  if (!existsSync(BIN)) throw new DemoExit(3, 'demo: run npm run build first');

  const pause = () => (env.pace > 0 ? sleep(env.pace) : Promise.resolve());
  const tmp = mkdtempSync(join(tmpdir(), 'undo-demo-'));
  chmodSync(tmp, 0o700);
  if (env.printTmp) say(`DEMO_TMP=${tmp}`);

  let admin: mysql.Connection | undefined;
  let locked = false;
  let created = false; // only a database this run created may be dropped
  let cleaned = false;
  const cleanup = async () => {
    if (cleaned) return;
    cleaned = true;
    if (admin && locked) {
      if (created) await admin.query(`DROP DATABASE IF EXISTS ${admin.escapeId(DB)}`).catch(() => undefined);
      await admin.query('SELECT RELEASE_LOCK(?)', [LOCK]).catch(() => undefined);
    }
    await admin?.end().catch(() => undefined);
    rmSync(tmp, { recursive: true, force: true });
  };
  const onSignal = () => void cleanup().finally(() => process.exit(130));
  process.once('SIGINT', onSignal);
  process.once('SIGTERM', onSignal);

  try {
    try {
      if (env.fault === 'unreachable') throw new Error(`connect ECONNREFUSED ${server.uri}`);
      admin = await mysql.createConnection({ uri: server.uri, charset: 'utf8mb4', supportBigNumbers: true, bigNumberStrings: true, dateStrings: true });
    } catch (e) {
      const detail = scrub(e instanceof Error ? e.message : String(e), server);
      throw new DemoExit(4, `demo: cannot reach the ${server.version} test server (is npm run db:up running?) ${detail}`);
    }
    const q = admin.escapeId(DB);
    const [got] = await admin.query<mysql.RowDataPacket[]>('SELECT GET_LOCK(?, 0) AS l', [LOCK]);
    if (Number(got[0]?.l) !== 1) throw new DemoExit(2, 'demo: another demo is running on this server; wait for it');
    locked = true;

    // An empty leftover database may be replaced. A database that holds anything but the marked demo table is not ours.
    const [existing] = await admin.query<mysql.RowDataPacket[]>('SELECT TABLE_NAME AS n, TABLE_COMMENT AS c FROM information_schema.TABLES WHERE TABLE_SCHEMA = ?', [DB]);
    const foreign = existing.filter((t) => !(t.n === 'users' && t.c === MARKER));
    if (foreign.length > 0) throw new DemoExit(2, `demo: ${DB} exists and holds a table that is not the demo table; not touching it`);
    await admin.query(`DROP DATABASE IF EXISTS ${q}`);
    await admin.query(`CREATE DATABASE ${q}`);
    created = true;

    say('mysql-undo demo');
    say(`Server: MySQL ${server.version} (throwaway test server)`);
    say();
    say(`1. A table "users" with 5 rows (database ${DB}).`);
    await admin.query(
      `CREATE TABLE ${q}.users (id INT PRIMARY KEY, name VARCHAR(40) NOT NULL, balance DECIMAL(12,2) NOT NULL, big BIGINT NOT NULL, at DATETIME(6) NOT NULL, note JSON NULL) ENGINE=InnoDB COMMENT='${MARKER}'`,
    );
    await admin.query(
      `INSERT INTO ${q}.users VALUES
        (1, 'Ada Lovelace', 1250.50, 9007199254740993, '2026-01-05 09:30:00.123456', '{"plan": "pro"}'),
        (2, 'Bo Zhang', 80.00, 42, '2026-02-11 17:45:10.000001', NULL),
        (3, 'Cy Müller', 15.25, -9007199254740993, '2026-03-01 00:00:00.000000', '{"plan": "free"}'),
        (4, 'Dee 🌿', 9999.99, 0, '2026-04-20 12:00:00.500000', NULL),
        (5, 'Eli Santos', 310.00, 7, '2026-05-09 23:59:59.999999', '{"plan": "pro"}')`,
    );
    const before = await snapshotTable(admin, DB, 'users');
    say(`   Waiting ${QUIET_GAP_MS / 1000} s so that the setup is outside the ${WINDOW} window.`);
    await sleep(QUIET_GAP_MS);
    say('   Ready.');
    say();
    await pause();

    say('2. The mistake: someone forgets the WHERE clause.');
    say('   $ mysql -e "UPDATE users SET balance = 0"');
    await admin.query(`UPDATE ${q}.users SET balance = 0`);
    await pause();
    say();

    say(`3. Find it. Nothing is written yet.`);
    say(`   $ mysql-undo --last ${WINDOW}`);
    const found = await runCli(['--last', WINDOW, '--json'], server, tmp);
    if (found.code !== 0) throw new DemoExit(1, `demo: mysql-undo could not list the change (exit ${found.code}; the change may have left the ${WINDOW} window)\n${scrub(found.err, server)}`);
    const doc = JSON.parse(found.out) as { result: { transactions: Array<{ id: string; counts: Array<{ schema: string; table: string; insert: number; update: number; delete: number }> }> } };
    const txs = doc.result.transactions;
    const tx = txs[0];
    if (txs.length !== 1 || !tx) throw new DemoExit(1, `demo: expected exactly one transaction in the window, found ${txs.length}: ${txs.map((t) => t.id).join(', ')}`);
    const c = tx.counts;
    if (c.length !== 1 || c[0]?.schema !== DB || c[0].table !== 'users' || c[0].update !== 5 || c[0].insert !== 0 || c[0].delete !== 0) {
      throw new DemoExit(1, `demo: the transaction is not the expected 5-row update: ${JSON.stringify(c)}`);
    }
    const listing = await runCli(['--last', WINDOW], server, tmp);
    process.stdout.write(`${listing.out.split('\n').filter((l) => !l.startsWith('No terminal:') && !l.startsWith('Choose by id')).join('\n').trimEnd()}\n`);
    await pause();
    say();

    say('4. Build the undo. It writes two files and still changes nothing.');
    say(`   $ mysql-undo --last ${WINDOW} --choose ${tx.id}`);
    const planned = await runCli(['--last', WINDOW, '--choose', tx.id, '--out-dir', tmp], server, tmp);
    if (planned.code !== 0) throw new DemoExit(1, `demo: mysql-undo could not build the undo (exit ${planned.code})\n${scrub(planned.out + planned.err, server)}`);
    say(`   Chosen: 1 transaction, ${c[0].update} rows updated.`);
    say('   undo.sql, the statements it will run:');
    for (const line of readFileSync(join(tmp, 'undo.sql'), 'utf8').split('\n')) {
      if (/^(UPDATE|INSERT|DELETE) /.test(line)) say(`     ${line.length > 100 ? `${line.slice(0, 100)}…` : line}`);
    }
    await pause();
    say();

    say('5. Apply it. It checks again, then changes every row in one transaction or none.');
    say('   $ mysql-undo apply undo.plan.json --yes   (--yes only because this is a throwaway database)');
    const applied = await runCli(['apply', join(tmp, 'undo.plan.json'), '--yes'], server, tmp);
    if (applied.code !== 0) throw new DemoExit(1, `demo: apply failed (exit ${applied.code})\n${scrub(applied.out + applied.err, server)}`);
    process.stdout.write(applied.out.split('\n').filter((l) => !l.startsWith('warning:')).join('\n'));
    await pause();
    say();

    say('6. Check: is the table identical to its snapshot from before the mistake?');
    const after = await snapshotTable(admin, DB, 'users');
    if (env.fault === 'compare' && after.rows[0]?.[2] !== undefined) after.rows[0][2] = 'NULL'; // a test-only fault: pretend one cell differs
    const diff = diffSnapshots(before, after);
    if (diff.length > 0) throw new DemoExit(1, `demo: table differs from its snapshot after undo\n${diff.join('\n')}`);
    say(`   Yes. ${after.rows.length} rows, every value and the table checksum match the snapshot.`);
    say();
    say('Done. The demo database is dropped.');
    return 0;
  } finally {
    await cleanup();
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
  }
}

main().then(
  (code) => process.exit(code),
  (e: unknown) => {
    if (e instanceof DemoExit) {
      process.stderr.write(`${e.message}\n`);
      process.exit(e.code);
    }
    if (e instanceof DemoGuardError) {
      process.stderr.write(`demo: ${e.message}\n`);
      process.exit(2);
    }
    const detail = e instanceof Error ? ALLOWED.reduce((t, a) => scrub(t, a), e.message) : '';
    process.stderr.write(`demo: unexpected error ${detail}\n`);
    process.exit(1);
  },
);
