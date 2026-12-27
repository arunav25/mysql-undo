import { describe, expect, it } from 'vitest';
import type { Conn } from '../../../src/db/session.js';
import { UndecodableEventError } from '../../../src/errors.js';
import { MemoryMeter } from '../../../src/memory.js';
import { indexScan } from '../../../src/window/index-scan.js';

interface Ev { t: string; end: number; info?: string }
const q = (end: number, info: string): Ev => ({ t: 'Query', end, info });
const map = (end: number, name: string): Ev => ({ t: 'Table_map', end, info: `table_id: 1 (${name})` });
const xid = (end: number): Ev => ({ t: 'Xid', end, info: 'COMMIT /* xid=1 */' });

/** Answers SHOW BINLOG EVENTS IN ? FROM ? LIMIT 0, ? from arrays. */
function conn(files: Record<string, Ev[]>): Conn {
  return {
    query: async (_sql: string, params: unknown[]) => {
      const [file, from, limit] = params as [string, number, number];
      const evs = (files[file] ?? []).filter((e) => e.end > from).slice(0, limit);
      return [evs.map((e) => ({ Event_type: e.t, End_log_pos: e.end, Info: e.info ?? '' })), []];
    },
  } as unknown as Conn;
}
const target = { schema: 'd', table: 't' };
const scan = (files: Record<string, Ev[]>, opts: Record<string, unknown> = {}) =>
  indexScan(conn(files), Object.keys(files), { file: Object.keys(files).at(-1) as string, position: 1e6 }, target, new MemoryMeter(1e9), {
    refuseCompression: true,
    ...opts,
  });

const ok: Ev[] = [{ t: 'Format_desc', end: 120 }, { t: 'Previous_gtids', end: 150 }, { t: 'Anonymous_Gtid', end: 200 }, q(250, 'BEGIN'), map(300, 'd.t'), { t: 'Write_rows', end: 350 }, xid(380)];

describe('indexScan event types', () => {
  it('accepts a Stop only when the caller says stops are clean, and reports its position', async () => {
    const files = { 'binlog.000001': [...ok, { t: 'Stop', end: 403 }], 'binlog.000002': [{ t: 'Format_desc', end: 120 }] };
    const res = await scan(files, { stopsClean: true });
    expect([...res.skippable]).toEqual(['binlog.000001:403']);
    await expect(scan(files)).rejects.toMatchObject({ eventType: 'Stop' });
    await expect(scan(files, { stopsClean: false })).rejects.toThrow(/binlog_error_action/);
  });
  it('refuses Incident, a made-up type and Unknown', async () => {
    for (const t of ['Incident', 'Made_up', 'Unknown', 'Heartbeat']) {
      const p = scan({ 'binlog.000001': [...ok, { t, end: 400 }] }, { stopsClean: true });
      await expect(p).rejects.toBeInstanceOf(UndecodableEventError);
      await expect(p).rejects.toMatchObject({ eventType: t });
    }
  });
  it('refuses partial JSON updates by the name the server uses', async () => {
    await expect(scan({ 'binlog.000001': [...ok, { t: 'Update_rows_partial', end: 400 }] })).rejects.toMatchObject({ eventType: 'PartialUpdateRows' });
  });
  it('still reads the XA_prepare of a transaction that does not touch the table', async () => {
    const res = await scan({ 'binlog.000001': [q(100, 'BEGIN'), map(150, 'd.other'), { t: 'XA_prepare', end: 200 }] });
    expect(res.relevantTransactions).toBe(0);
  });
});

describe('indexScan file boundary', () => {
  const next: Ev[] = [{ t: 'Format_desc', end: 120 }];
  it('refuses an open transaction on the target at a file change', async () => {
    await expect(scan({ 'binlog.000001': [q(100, 'BEGIN'), map(150, 'd.t')], 'binlog.000002': next })).rejects.toMatchObject({ eventType: 'Group' });
  });
  it('refuses an open transaction with no table map at a file change', async () => {
    await expect(scan({ 'binlog.000001': [q(100, 'BEGIN')], 'binlog.000002': next })).rejects.toMatchObject({ eventType: 'Group' });
  });
  it('drops an open transaction on another table with a warning and does not merge it', async () => {
    const res = await scan({
      'binlog.000001': [q(100, 'BEGIN'), map(150, 'd.other')],
      'binlog.000002': [...next, q(200, 'BEGIN'), map(250, 'd.t'), xid(300)],
    });
    expect(res.warnings).toHaveLength(1);
    expect(res.relevantTransactions).toBe(1);
  });
  it('in ddlOnly mode an open transaction does not hide a DDL of the next file', async () => {
    const res = await scan(
      { 'binlog.000001': [q(100, 'BEGIN')], 'binlog.000002': [...next, q(200, 'ALTER TABLE d.t ADD COLUMN x INT')] },
      { ddlOnly: true },
    );
    expect(res.sightings.map((s) => s.kind)).toEqual(['ddl']);
  });
  it('accepts a window that ends exactly on the Stop', async () => {
    const files = { 'binlog.000001': [...ok, { t: 'Stop', end: 403 }] };
    const res = await indexScan(conn(files), Object.keys(files), { file: 'binlog.000001', position: 403 }, target, new MemoryMeter(1e9), {
      refuseCompression: true,
      stopsClean: true,
    });
    expect(res.skippable.has('binlog.000001:403')).toBe(true);
  });
});
