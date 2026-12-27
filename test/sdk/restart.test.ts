// Reads a real Stop event. The first log file of each shared server ends with the Stop that the server wrote when
// its container was first initialised and restarted. Nothing here restarts, stops or changes a server.
import type { RowDataPacket } from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import { parseUri } from '../../src/args.js';
import { EVENT_TYPES, classifyName } from '../../src/binlog-events.js';
import { firstEventEnd } from '../../src/db/settings.js';
import type { Conn } from '../../src/db/session.js';
import { TransactionGrouper } from '../../src/group/transactions.js';
import { MemoryMeter } from '../../src/memory.js';
import { Redactor } from '../../src/redact.js';
import { ZongjiReader } from '../../src/reader/zongji-reader.js';
import { indexScan } from '../../src/window/index-scan.js';
import type { ReaderEvent } from '../../src/reader/types.js';
import { servers } from '../helpers/servers.js';
import { connect } from '../helpers/sdk.js';

const FIRST = 'binlog.000001';
const SECOND = 'binlog.000002';

describe.each(servers)('MySQL $version: read across a real Stop event', ({ uri }) => {
  async function setup() {
    const admin = await connect(uri);
    const [rows] = await admin.query<RowDataPacket[]>('SHOW BINLOG EVENTS IN ?', [FIRST]);
    const stop = rows.at(-1);
    expect(stop?.Event_type, `${FIRST} must end with a Stop event on this server`).toBe('Stop');
    const second = await firstEventEnd(admin as unknown as Conn, SECOND);
    const reader = new ZongjiReader(parseUri(uri), { tls: undefined, allowPublicKeyRetrieval: true }, new Redactor(uri));
    const ctl = () => ({ signal: new AbortController().signal, timeoutMs: 15000, serverId: 4_000_000 + Math.floor(Math.random() * 1_000_000) });
    const scan = (stopsClean?: boolean) =>
      indexScan(
        admin as unknown as Conn,
        [FIRST, SECOND],
        { file: SECOND, position: second },
        { schema: 'none', table: 'none' },
        new MemoryMeter(1e9),
        { refuseCompression: false, ddlOnly: true, from: Number(stop?.Pos), ...(stopsClean === undefined ? {} : { stopsClean }) },
      );
    return { admin, stop: stop as RowDataPacket, second, reader, ctl, scan };
  }

  it('streams over the Stop into the next file and ends at the window end', async () => {
    const { admin, stop, second, reader, ctl, scan } = await setup();
    try {
      const index = await scan(true);
      expect(index.skippable.has(`${FIRST}:${Number(stop.End_log_pos)}`)).toBe(true);
      const events: unknown[] = [];
      await reader.stream(
        { start: { file: FIRST, position: Number(stop.Pos) }, end: { file: SECOND, position: second }, schemas: new Set(), skippable: index.skippable },
        (e) => events.push(e),
        ctl(),
      );
      expect(events).toEqual([]); // no row data between the Stop and the first event of the next file
    } finally {
      await admin.end();
    }
  });

  it('ends at a window end that lies exactly on the Stop', async () => {
    const { admin, stop, reader, ctl, scan } = await setup();
    try {
      const index = await scan(true);
      await reader.stream(
        {
          start: { file: FIRST, position: Number(stop.Pos) },
          end: { file: FIRST, position: Number(stop.End_log_pos) },
          schemas: new Set(),
          skippable: index.skippable,
        },
        () => undefined,
        ctl(),
      );
    } finally {
      await admin.end();
    }
  });

  it('returns the rows before the Stop and the transaction after it, exactly and in order', async () => {
    // Before the Stop: the last transaction of the first file, which loads mysql.time_zone_name when the image is
    // initialised. After it: the first transaction of the second file, which belongs to the running server.
    // Rows after the Stop are not decoded: the tests of other suites drop their tables, so only schema "mysql" is read.
    const { admin, stop, reader, ctl } = await setup();
    try {
      const [r1] = await admin.query<RowDataPacket[]>('SHOW BINLOG EVENTS IN ?', [FIRST]);
      const [r2] = await admin.query<RowDataPacket[]>('SHOW BINLOG EVENTS IN ?', [SECOND]);
      const begin = [...r1].reverse().find((e) => e.Event_type === 'Query' && e.Info === 'BEGIN');
      const xid1 = [...r1].reverse().find((e) => e.Event_type === 'Xid');
      const xid2 = r2.find((e) => e.Event_type === 'Xid');
      expect(begin && xid1 && xid2).toBeTruthy();
      const events: ReaderEvent[] = [];
      const index = await indexScan(
        admin as unknown as Conn,
        [FIRST, SECOND],
        { file: SECOND, position: Number(xid2?.End_log_pos) },
        { schema: 'mysql', table: 'time_zone_name' },
        new MemoryMeter(1e9),
        { refuseCompression: false, from: Number(begin?.Pos), stopsClean: true },
      );
      expect(index.skippable).toEqual(new Set([`${FIRST}:${Number(stop.End_log_pos)}`]));
      await reader.stream(
        {
          start: { file: FIRST, position: Number(begin?.Pos) },
          end: { file: SECOND, position: Number(xid2?.End_log_pos) },
          schemas: new Set(['mysql']),
          skippable: index.skippable,
        },
        (e) => events.push(e),
        ctl(),
      );
      const kinds = events.map((e) => e.kind);
      const firstCommit = kinds.indexOf('commit');
      expect(kinds.slice(0, 2)).toEqual(['begin', 'rows']);
      expect(events[firstCommit]?.at).toEqual({ file: FIRST, position: Number(xid1?.End_log_pos) });
      // Every event before the first commit is in the first file; everything after it is in the second.
      expect(events.slice(0, firstCommit + 1).every((e) => e.at.file === FIRST)).toBe(true);
      const after = events.slice(firstCommit + 1);
      // Other suites may have logged statements before the first transaction; the window ends on its commit.
      expect(after.map((e) => e.kind).slice(-2)).toEqual(['begin', 'commit']);
      expect(after.every((e) => e.kind === 'statement' || e.kind === 'begin' || e.kind === 'commit')).toBe(true);
      expect(after.every((e) => e.at.file === SECOND)).toBe(true);
      expect(after.at(-1)?.at).toEqual({ file: SECOND, position: Number(xid2?.End_log_pos) });

      const grouper = new TransactionGrouper(new MemoryMeter(1e9), { schema: 'mysql', table: 'time_zone_name' }, 0);
      for (const e of events) grouper.push(e);
      grouper.finish({ file: SECOND, position: Number(xid2?.End_log_pos) });
      expect(grouper.kept).toHaveLength(1);
      const names = grouper.kept[0]?.changes.filter((c) => c.table === 'time_zone_name');
      expect(names?.length).toBeGreaterThan(0);
      expect(names?.every((c) => c.op === 'insert' && c.before === null && c.columns.join() === 'Name,Time_zone_id')).toBe(true);
      // Every decoded row is exactly the row that the server holds now (nothing deletes these rows).
      const [tz] = await admin.query<RowDataPacket[]>('SELECT Name, Time_zone_id FROM mysql.time_zone_name');
      const held = new Map(tz.map((r) => [String(r.Name), Number(r.Time_zone_id)]));
      for (const c of names ?? []) expect(held.get(String(c.after?.[0]))).toBe(Number(c.after?.[1]));
    } finally {
      await admin.end();
    }
  });

  it('refuses the Stop when the index scan did not name it', async () => {
    const { admin, stop, second, reader, ctl } = await setup();
    try {
      await expect(
        reader.stream(
          { start: { file: FIRST, position: Number(stop.Pos) }, end: { file: SECOND, position: second }, schemas: new Set() },
          () => undefined,
          ctl(),
        ),
      ).rejects.toMatchObject({ code: 'UNDECODABLE_EVENT', eventType: 'Unknown' });
    } finally {
      await admin.end();
    }
  });

  it('makes the index scan refuse the Stop unless stops are known to be clean', async () => {
    const { admin, scan } = await setup();
    try {
      await expect(scan()).rejects.toMatchObject({ code: 'UNDECODABLE_EVENT', eventType: 'Stop' });
      await expect(scan(false)).rejects.toMatchObject({ eventType: 'Stop' });
    } finally {
      await admin.end();
    }
  });

  it('knows every event type that this server wrote to its retained logs', async () => {
    const admin = await connect(uri);
    try {
      const [logs] = await admin.query<RowDataPacket[]>('SHOW BINARY LOGS');
      const names = new Set<string>();
      // Sample the head and the tail of the retained logs; reading all of them is slow.
      for (const l of [...logs.slice(0, 5), ...logs.slice(-5)]) {
        const [rows] = await admin.query<RowDataPacket[]>('SHOW BINLOG EVENTS IN ?', [String(l.Log_name)]);
        for (const r of rows) names.add(String(r.Event_type));
      }
      const unknown = [...names].filter((n) => !classifyName(n));
      expect(unknown, `Event types missing from src/binlog-events.ts (${EVENT_TYPES.length} known)`).toEqual([]);
    } finally {
      await admin.end();
    }
  });
});
