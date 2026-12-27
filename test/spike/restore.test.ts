import { describe, expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { openSession } from '../../spike/reader/connection.js';
import { diffSnapshots, snapshotTable } from '../../spike/restore/snapshot.js';
import { restoreFromBeforeImages } from '../../spike/restore/restore.js';
import { ReaderRefusal } from '../../spike/reader/types.js';
import { getBinlogPosition, scanBetween, withDatabase } from './helpers.js';

describe.each(servers)('MySQL $version: bad UPDATE, read, restore', ({ version, uri }) => {
  it('restores a table with a primary key to its snapshot exactly', async () => {
    await withDatabase(uri, async ({ admin, reg, db }) => {
      await admin.query(
        `CREATE TABLE ${db}.t (id INT PRIMARY KEY, name VARCHAR(40), amount DECIMAL(20,4), big BIGINT, at DATETIME(6),
           raw VARBINARY(32), emoji VARCHAR(20) CHARACTER SET utf8mb4, maybe INT NULL)`,
      );
      const rows = Array.from({ length: 50 }, (_, i) => [
        i + 1,
        `name ${i}`,
        `${i}${i}.1234`,
        `${9007199254740993n + BigInt(i)}`,
        `2024-01-0${(i % 9) + 1} 10:20:30.12345${i % 10}`,
        Buffer.from([0xff, 0xfe, i, 0x00]),
        '😀 ok',
        i % 3 === 0 ? null : i,
      ]);
      await admin.query(`INSERT INTO ${db}.t VALUES ?`, [rows]);

      const snapshot = await snapshotTable(admin, db, 't');
      const start = await getBinlogPosition(admin);
      await admin.query(`UPDATE ${db}.t SET name = 'oops', amount = 0, big = 0, at = NULL, raw = NULL, emoji = 'x', maybe = 1`);
      const end = await getBinlogPosition(admin);

      // The damage is real: a no-op UPDATE could not pass this test.
      const damaged = await snapshotTable(admin, db, 't');
      expect(diffSnapshots(snapshot, damaged).length).toBeGreaterThan(0);

      const { changes, scan } = await scanBetween(uri, start, end, db);
      expect(scan.emitted).toBe(50);
      expect(changes.every((c) => c.op === 'update')).toBe(true);
      expect(scan.lastEnd).toEqual({ file: end.file, position: end.position });

      const restored = await restoreFromBeforeImages(admin, reg, db, 't', changes);
      expect(restored.restored).toBe(50);
      expect(diffSnapshots(snapshot, await snapshotTable(admin, db, 't'))).toEqual([]);
    });
  });

  it('restores a composite primary key, including a changed key', async () => {
    await withDatabase(uri, async ({ admin, reg, db }) => {
      await admin.query(`CREATE TABLE ${db}.t (a INT, b VARCHAR(10), v VARCHAR(10), PRIMARY KEY (a, b))`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,'x','p'),(1,'y','q'),(2,'x','r')`);
      const snapshot = await snapshotTable(admin, db, 't');
      const start = await getBinlogPosition(admin);
      await admin.query(`UPDATE ${db}.t SET a = a + 10, v = 'bad'`);
      const end = await getBinlogPosition(admin);
      const { changes } = await scanBetween(uri, start, end, db);
      await restoreFromBeforeImages(admin, reg, db, 't', changes);
      expect(diffSnapshots(snapshot, await snapshotTable(admin, db, 't'))).toEqual([]);
    });
  });

  it('reads every row of a multi-event UPDATE and matches the binlog event count', async () => {
    await withDatabase(uri, async ({ admin, reg, db }) => {
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v VARCHAR(2000))`);
      const rows = Array.from({ length: 40 }, (_, i) => [i, 'a'.repeat(1500)]);
      await admin.query(`INSERT INTO ${db}.t VALUES ?`, [rows]);
      const snapshot = await snapshotTable(admin, db, 't');
      const start = await getBinlogPosition(admin);
      await admin.query(`UPDATE ${db}.t SET v = REPEAT('b', 1500)`);
      const end = await getBinlogPosition(admin);
      const { changes, scan } = await scanBetween(uri, start, end, db);
      expect(scan.emitted).toBe(40);
      expect(scan.rowEventsSeen).toBeGreaterThan(1); // the 8 KiB row event limit splits the statement

      // Silent-skip cross-check: count Update_rows events in the same range through the server.
      const [events] = await admin.query<import('mysql2/promise').RowDataPacket[]>(
        'SHOW BINLOG EVENTS IN ? FROM ?',
        [start.file, start.position],
      );
      // Events of other databases may be in the range: count the Update_rows that follow this table's Table_map.
      let serverCount = 0;
      let currentTable = '';
      for (const e of events) {
        if (Number(e.End_log_pos) > end.position) break;
        if (e.Event_type === 'Table_map') currentTable = String(e.Info);
        if (e.Event_type === 'Update_rows' && currentTable.includes(`(${db}.t)`)) serverCount += 1;
      }
      expect(serverCount).toBe(scan.rowEventsSeen);

      await restoreFromBeforeImages(admin, reg, db, 't', changes);
      expect(diffSnapshots(snapshot, await snapshotTable(admin, db, 't'))).toEqual([]);
    });
  });

  it('refuses unsafe restores and rolls back on a mismatch', async () => {
    await withDatabase(uri, async ({ admin, reg, db }) => {
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT)`);
      await admin.query(`CREATE TABLE ${db}.nokey (v INT)`);
      await admin.query(`INSERT INTO ${db}.t VALUES (1,1),(2,2),(3,3)`);
      const start = await getBinlogPosition(admin);
      await admin.query(`UPDATE ${db}.t SET v = v + 100`);
      const end = await getBinlogPosition(admin);
      const { changes } = await scanBetween(uri, start, end, db);

      // Not created by this run.
      await expect(restoreFromBeforeImages(admin, reg, 'mysql', 't', changes)).rejects.toMatchObject({ code: 'restore-guard' });
      // No primary key.
      await expect(restoreFromBeforeImages(admin, reg, db, 'nokey', changes)).rejects.toMatchObject({ code: 'restore-guard' });

      // Another session deletes a row; the restore must roll back and leave the damaged state.
      await admin.query(`DELETE FROM ${db}.t WHERE id = 1`);
      const damaged = await snapshotTable(admin, db, 't');
      const err = await restoreFromBeforeImages(admin, reg, db, 't', changes).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ReaderRefusal);
      expect((err as ReaderRefusal).code).toBe('restore-count-mismatch');
      expect(diffSnapshots(damaged, await snapshotTable(admin, db, 't'))).toEqual([]);
    });
  }, 60_000);

  it(`runs on ${version} with the expected server`, async () => {
    const c = await openSession(uri);
    try {
      const [[row]] = await c.query<import('mysql2/promise').RowDataPacket[]>('SELECT VERSION() AS v');
      expect(String(row?.v)).toMatch(new RegExp(`^${version.replace('.', '\\.')}\\.`));
    } finally {
      await c.end();
    }
  });
});
