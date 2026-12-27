import { spawn } from 'node:child_process';
import { afterAll, describe, expect, it } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
import { servers } from '../helpers/servers.js';
import { openSession, parseUri } from '../../spike/reader/connection.js';
import { comparePositions, getBinlogPosition as positionOf, parseFileIndex } from '../../spike/reader/position.js';
import { findDdl } from '../../spike/reader/ddl.js';
import { scanRange } from '../../spike/reader/zongji-reader.js';
import { ReaderRefusal, type Conn } from '../../spike/reader/types.js';
import { restoreFromBeforeImages } from '../../spike/restore/restore.js';
import { diffSnapshots, snapshotTable } from '../../spike/restore/snapshot.js';
import { getBinlogPosition, scanBetween, withDatabase } from './helpers.js';
import { ProbeLog, errorInfo } from './probe-log.js';

async function replicaIds(c: Conn): Promise<number[]> {
  const [rows] = await c.query<RowDataPacket[]>('SHOW REPLICAS');
  return rows.map((r) => Number(r.Server_Id));
}

async function waitUntil(fn: () => Promise<boolean>, ms = 3000): Promise<boolean> {
  const stop = Date.now() + ms;
  while (Date.now() < stop) {
    if (await fn()) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return fn();
}

describe.each(servers)('MySQL $version: reading a binlog range', ({ version, uri }) => {
  const log = new ProbeLog('range', version, uri);
  afterAll(() => log.flush());

  it('stops at the recorded end position while another connection keeps writing', async () => {
    await withDatabase(uri, async ({ admin, reg, db }) => {
      const other = await reg.create(admin);
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT)`);
      await admin.query(`CREATE TABLE ${other}.noise (id INT AUTO_INCREMENT PRIMARY KEY, v INT)`);
      await admin.query(`INSERT INTO ${db}.t VALUES ?`, [Array.from({ length: 100 }, (_, i) => [i, i])]);

      const writer = await openSession(uri);
      let running = true;
      let written = 0;
      const loop = (async () => {
        while (running) {
          await writer.query(`INSERT INTO ${other}.noise (v) VALUES (1)`);
          written += 1;
        }
      })();
      try {
        await waitUntil(async () => written > 5);
        const start = await getBinlogPosition(admin);
        await admin.query(`UPDATE ${db}.t SET v = v + 1`);
        const end = await getBinlogPosition(admin);
        const writtenAtEnd = written;
        // Writes continue after the end position is recorded.
        await waitUntil(async () => written > writtenAtEnd + 20);
        const t0 = Date.now();
        const { scan, changes } = await scanBetween(uri, start, end, db);
        log.set('stopAtEnd', { elapsedMs: Date.now() - t0, writerRowsAtEnd: writtenAtEnd, writerRowsAfterScan: written, emitted: scan.emitted, ignoredBeyondEnd: scan.ignoredBeyondEnd, rowEventsSeen: scan.rowEventsSeen });
        expect(scan.emitted).toBe(100);
        expect(changes).toHaveLength(100);
        expect(scan.lastEnd).toEqual({ file: end.file, position: end.position });
        for (const c of changes) expect(comparePositions(c.end, end)).toBeLessThanOrEqual(0);
        expect(scan.stoppedBy).toBe('end-position');
        expect(written).toBeGreaterThan(writtenAtEnd);
        // The dump connection is gone from the server (the reader's replica id is no longer registered).
        expect(await waitUntil(async () => !(await replicaIds(admin)).includes(scan.serverId))).toBe(true);
      } finally {
        running = false;
        await loop;
        await writer.end();
      }
    });
  }, 60_000);

  it('exits with code 0 and leaves no connection when run as a child process', async () => {
    await withDatabase(uri, async ({ admin, db }) => {
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT)`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,1),(2,2),(3,3)`);
      const start = await getBinlogPosition(admin);
      await admin.query(`UPDATE ${db}.t SET v = 0`);
      const end = await getBinlogPosition(admin);

      const t0 = Date.now();
      const child = spawn(
        process.execPath,
        ['--import', 'tsx', 'spike/cli/read-range.ts', '--db', db, '--start-file', start.file, '--start-pos', String(start.position), '--end-file', end.file, '--end-pos', String(end.position)],
        { env: { ...process.env, SPIKE_DATABASE_URL: uri }, stdio: ['ignore', 'pipe', 'pipe'] },
      );
      const killer = setTimeout(() => child.kill('SIGKILL'), 30_000);
      let out = '';
      let err = '';
      child.stdout.on('data', (d: Buffer) => (out += d.toString()));
      child.stderr.on('data', (d: Buffer) => (err += d.toString()));
      const code = await new Promise<number | null>((resolve) => child.on('close', resolve));
      clearTimeout(killer);
      const elapsedMs = Date.now() - t0;

      expect(code, err).toBe(0);
      expect(out.trim().split('\n')).toHaveLength(1);
      const summary = JSON.parse(out) as { emitted: number; serverId: number; stoppedBy: string };
      expect(summary).toMatchObject({ emitted: 3, stoppedBy: 'end-position' });
      expect(() => process.kill(child.pid ?? 0, 0)).toThrow();
      expect(await waitUntil(async () => !(await replicaIds(admin)).includes(summary.serverId))).toBe(true);
      log.set('childProcess', { exitCode: code, elapsedMs, summary });
      expect(elapsedMs).toBeLessThan(20_000);
    });
  }, 60_000);

  it('reads two transactions across FLUSH BINARY LOGS, in order', async () => {
    await withDatabase(uri, async ({ admin, reg, db }) => {
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT)`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,10),(2,20)`);
      const snapshot = await snapshotTable(admin, db, 't');
      const start = await getBinlogPosition(admin);
      await admin.query(`UPDATE ${db}.t SET v = 11 WHERE id = 1`);
      await admin.query('FLUSH BINARY LOGS');
      await admin.query(`UPDATE ${db}.t SET v = 22 WHERE id = 2`);
      const end = await getBinlogPosition(admin);
      expect(parseFileIndex(end.file)).toBeGreaterThan(parseFileIndex(start.file));

      const { changes, scan } = await scanBetween(uri, start, end, db);
      expect(changes.map((c) => c.after?.id)).toEqual([1, 2]);
      expect(parseFileIndex(changes[0]?.end.file ?? '')).toBeLessThan(parseFileIndex(changes[1]?.end.file ?? ''));
      expect(scan.lastEnd).toEqual({ file: end.file, position: end.position });
      await restoreFromBeforeImages(admin, reg, db, 't', changes);
      expect(diffSnapshots(snapshot, await snapshotTable(admin, db, 't'))).toEqual([]);
      log.set('rotation', { startFile: start.file, endFile: end.file });
    });
  });

  it('returns an empty range without connecting', async () => {
    const scan = await scanRange({
      uri: `mysql://nobody:never-used@${parseUri(uri).host}:1`,
      start: { file: 'binlog.000001', position: 500 },
      end: { file: 'binlog.000001', position: 500 },
      profile: 'strict',
      onChange: () => {
        throw new Error('no rows expected');
      },
    });
    expect(scan.stoppedBy).toBe('empty-range');
    await expect(
      scanRange({ uri, start: { file: 'binlog.000002', position: 4 }, end: { file: 'binlog.000001', position: 4 }, profile: 'strict', onChange: () => undefined }),
    ).rejects.toMatchObject({ code: 'reader-error' });
  });

  it('answers the position commands as documented for this version', async () => {
    const c = await openSession(uri);
    try {
      const results: Record<string, unknown> = {};
      for (const sql of ['SHOW BINARY LOG STATUS', 'SHOW MASTER STATUS'] as const) {
        try {
          const [rows] = await c.query<RowDataPacket[]>(sql);
          results[sql] = { ok: true, columns: Object.keys(rows[0] ?? {}) };
        } catch (err) {
          results[sql] = { ok: false, ...errorInfo(err) };
        }
      }
      const used = await positionOf(c);
      log.set('positionCommands', { ...results, helperUses: used.command });
      expect((results['SHOW BINARY LOG STATUS'] as { ok: boolean }).ok || (results['SHOW MASTER STATUS'] as { ok: boolean }).ok).toBe(true);
      if (version === '8.4') {
        expect(results['SHOW MASTER STATUS']).toMatchObject({ ok: false });
        expect(results['SHOW BINARY LOG STATUS']).toMatchObject({ ok: true });
      }
    } finally {
      await c.end();
    }
  });

  it('event timestamps have whole seconds; records the --last edge error', async () => {
    await withDatabase(uri, async ({ admin, db }) => {
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT)`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,1)`);
      const errors: number[] = [];
      for (let i = 0; i < 6; i++) {
        const start = await getBinlogPosition(admin);
        const [[before]] = await admin.query<RowDataPacket[]>('SELECT UNIX_TIMESTAMP(NOW(6)) AS t');
        await admin.query(`UPDATE ${db}.t SET v = v + 1`);
        const [[after]] = await admin.query<RowDataPacket[]>('SELECT UNIX_TIMESTAMP(NOW(6)) AS t');
        const end = await getBinlogPosition(admin);
        const { changes, scan } = await scanBetween(uri, start, end, db);
        expect(scan.eventTimestampsMs.length).toBeGreaterThan(0);
        for (const ts of scan.eventTimestampsMs) expect(ts % 1000).toBe(0);
        // Event time minus the client's clock read before the statement, in ms. Both are the server's clock.
        errors.push((changes[0]?.timestampMs ?? 0) - Number(before?.t) * 1000);
        expect(changes[0]?.timestampMs).toBeLessThanOrEqual(Number(after?.t) * 1000);
        await new Promise((r) => setTimeout(r, 170));
      }
      log.set('eventTimestamps', { wholeSecondsOnly: true, eventMinusStatementStartMs: { min: Math.min(...errors), max: Math.max(...errors) } });
    });
  });

  it('shows DDL between events in the binlog, including in a later file', async () => {
    await withDatabase(uri, async ({ admin, db }) => {
      const outcomes: Record<string, unknown> = {};
      const variants: Array<{ name: string; ddl: string; rotate: boolean }> = [
        { name: 'ADD COLUMN', ddl: 'ADD COLUMN c INT', rotate: false },
        { name: 'RENAME COLUMN (same width)', ddl: 'RENAME COLUMN a TO a2', rotate: false },
        { name: 'MODIFY to another type (same width)', ddl: 'MODIFY a VARCHAR(20)', rotate: false },
        { name: 'DROP COLUMN b, ADD COLUMN b2', ddl: 'DROP COLUMN b, ADD COLUMN b2 VARCHAR(5)', rotate: false },
        { name: 'ADD COLUMN in the middle (AFTER id)', ddl: 'ADD COLUMN c VARCHAR(5) AFTER id', rotate: false },
        { name: 'DROP COLUMN a', ddl: 'DROP COLUMN a', rotate: false },
        { name: 'ADD COLUMN after FLUSH BINARY LOGS', ddl: 'ADD COLUMN c INT', rotate: true },
      ];
      for (const [i, v] of variants.entries()) {
        const t = `d${i}`;
        await admin.query(`CREATE TABLE ${db}.${t} (id INT PRIMARY KEY, a INT, b VARCHAR(5))`);
        await admin.query(`INSERT INTO ${db}.${t} VALUES (1, 10, 'x'), (2, 20, 'y')`);
        const start = await getBinlogPosition(admin);
        await admin.query(`UPDATE ${db}.${t} SET a = a + 1, b = 'z'`);
        if (v.rotate) await admin.query('FLUSH BINARY LOGS');
        await admin.query(`ALTER TABLE ${db}.${t} ${v.ddl}`);
        const end = await getBinlogPosition(admin);

        const ddl = await findDdl(admin, start, end);
        expect(ddl.some((d) => /ALTER TABLE/i.test(d.sql) && d.sql.includes(t))).toBe(true);

        const seen: unknown[] = [];
        try {
          const { scan, changes } = await scanBetween(uri, start, end, db);
          outcomes[v.name] = {
            readerOutcome: 'read without error',
            columnNamesInBeforeImage: Object.keys(changes[0]?.before ?? {}),
            before: changes[0]?.before ?? null,
            readerSawDdl: scan.ddl.length,
          };
          seen.push(changes);
        } catch (err) {
          outcomes[v.name] = { readerOutcome: err instanceof ReaderRefusal ? `refused (${err.code})` : 'error', ...errorInfo(err) };
        }
        (outcomes[v.name] as Record<string, unknown>).binlogDdlScan = ddl.map((d) => d.sql);
      }
      log.set('ddlEvidence', outcomes);
    });
  }, 60_000);

  it('shows an applied undo in the binlog, and what could mark it', async () => {
    await withDatabase(uri, async ({ admin, reg, db }) => {
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT)`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,1),(2,2)`);
      const start = await getBinlogPosition(admin);
      await admin.query(`UPDATE ${db}.t SET v = v + 100`);
      const afterDamage = await getBinlogPosition(admin);
      const { changes } = await scanBetween(uri, start, afterDamage, db);

      // By default the SQL text is not in the binlog.
      const plain = await scanBetween(uri, start, afterDamage, db);
      expect(plain.scan.rowsQuery).toEqual([]);

      // The restore, run through a session that logs the statement text and marks it.
      const marked = await openSession(uri, { sqlMode: '', variables: { binlog_rows_query_log_events: 'ON' } });
      try {
        await marked.query('SET @mysql_undo_marker = 1');
        await restoreFromBeforeImages(marked, reg, db, 't', changes);
      } finally {
        await marked.end();
      }
      // A statement with a marker comment, to see whether a marker survives into the binlog.
      const tagged = await openSession(uri, { variables: { binlog_rows_query_log_events: 'ON' } });
      try {
        await tagged.query(`/* mysql-undo apply plan=abc123 */ UPDATE ${db}.t SET v = v + 1000 WHERE id = 1`);
        await tagged.query(`/* mysql-undo apply plan=abc123 */ UPDATE ${db}.t SET v = v + 1000 WHERE id = 2`);
      } finally {
        await tagged.end();
      }
      const end = await getBinlogPosition(admin);
      const all = await scanBetween(uri, start, end, db);
      const updates = all.changes.filter((c) => c.op === 'update');
      // Damage (2 rows) and undo (2 rows) look the same: UPDATE events on the same table.
      expect(updates).toHaveLength(6); // damage (2), restore (2) and the two tagged statements
      expect(all.scan.rowsQuery.length).toBeGreaterThan(0);
      const markerSurvives = all.scan.rowsQuery.some((q) => q.includes('mysql-undo apply plan=abc123'));

      const [events] = await admin.query<RowDataPacket[]>('SHOW BINLOG EVENTS IN ? FROM ?', [start.file, start.position]);
      log.set('undoVisible', {
        updateRowsInRange: updates.length,
        rowsQueryWithSessionFlag: all.scan.rowsQuery.map((s) => s.slice(0, 120)),
        rowsQueryByDefault: plain.scan.rowsQuery,
        markerCommentSurvivesInRowsQuery: markerSurvives,
        eventTypes: [...new Set(events.map((e) => String(e.Event_type)))],
        note: 'No marker is in the row events. Only Rows_query (session flag) carries statement text, and the writer must opt in.',
      });
    });
  });

  it('records which time-related and log settings the server reports', async () => {
    const c = await openSession(uri);
    try {
      const [[row]] = await c.query<RowDataPacket[]>(
        `SELECT @@binlog_row_event_max_size AS rowEventMaxSize, @@binlog_checksum AS checksum, @@gtid_mode AS gtidMode,
                @@binlog_expire_logs_seconds AS expireSeconds, @@max_binlog_size AS maxBinlogSize,
                @@binlog_transaction_compression AS compression, @@binlog_row_value_options AS rowValueOptions,
                @@binlog_rows_query_log_events AS rowsQuery, @@version_comment AS versionComment`,
      );
      log.set('serverSettings', row);
      expect(row).toBeTruthy();
    } finally {
      await c.end();
    }
  });
});
