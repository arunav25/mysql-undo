import { describe, expect, it } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
import { servers } from '../helpers/servers.js';
import { openSession } from '../../spike/reader/connection.js';
import { secretsOf } from '../../spike/safety/redact.js';
import { allCases } from '../../spike/precision/cases.js';
import { classify, describeReaderValue, type ServerValue } from '../../spike/precision/canon.js';
import { clip, writeEvidence, type PrecisionCell } from '../../spike/precision/evidence.js';
import type { Conn, DecodeProfile, RowChange } from '../../spike/reader/types.js';
import { getBinlogPosition, scanBetween, withDatabase } from './helpers.js';
import { readFileSync } from 'node:fs';

const zongjiVersion = (JSON.parse(readFileSync('node_modules/@vlasky/zongji/package.json', 'utf8')) as { version: string }).version;
const profiles: DecodeProfile[] = ['default', 'strict', 'strict-utf8mb4'];

async function readServer(reader: Conn, db: string, table: string, c: (typeof cases)[number]): Promise<ServerValue> {
  const text =
    c.textExpr ?? (c.kind === 'text' ? 'CAST(CONVERT(v USING utf8mb4) AS CHAR)' : c.kind === 'binary' || c.kind === 'bit' ? "''" : 'CAST(v AS CHAR)');
  const hex = c.hexExpr ?? (c.kind === 'text' ? 'HEX(CONVERT(v USING utf8mb4))' : "''");
  const [rows] = await reader.query<RowDataPacket[]>(`SELECT v IS NULL AS isnull, ${text} AS t, ${hex} AS h FROM ${db}.${table} WHERE id = 1`);
  const r = rows[0];
  if (!r) throw new Error('row missing');
  return { isNull: Number(r.isnull) === 1, text: String(r.t ?? ''), hex: String(r.h ?? '') };
}
const cases = allCases();

describe.each(servers)('MySQL $version: type precision through zongji', ({ version, uri }) => {
  const cells: PrecisionCell[] = [];
  const harnessErrors: string[] = [];
  let environment: Record<string, string> = {};

  it('measures every column type, before and after image, in both decode profiles', async () => {
    await withDatabase(uri, async ({ admin, db }) => {
      const reader = await openSession(uri, { timeZone: '+00:00', sqlMode: '' });
      const writers = new Map<string, Conn>();
      const serverValues = new Map<string, { before: ServerValue; after: ServerValue }>();
      try {
        const [[v]] = await admin.query<RowDataPacket[]>('SELECT VERSION() AS v');
        environment = {
          server: String(v?.v),
          zongji: zongjiVersion,
          node: process.version,
          processTimeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
          run: new Date().toISOString().slice(0, 10),
        };
        const start = await getBinlogPosition(admin);

        for (const [i, c] of cases.entries()) {
          const table = `c${i}`;
          try {
            await admin.query(`CREATE TABLE ${db}.${table} (id INT PRIMARY KEY, v ${c.def})`);
            const tz = c.timeZone ?? '+00:00';
            let w = writers.get(tz);
            if (!w) {
              w = await openSession(uri, { timeZone: tz, sqlMode: '' });
              writers.set(tz, w);
            }
            await w.query(`INSERT INTO ${db}.${table} (id, v) VALUES (1, ${c.before})`);
            const before = await readServer(reader, db, table, c);
            await w.query(`UPDATE ${db}.${table} SET v = ${c.after} WHERE id = 1`);
            const after = await readServer(reader, db, table, c);
            serverValues.set(table, { before, after });
          } catch (err) {
            harnessErrors.push(`${c.type} / ${c.name}: ${(err as Error).message}`);
          }
        }
        const end = await getBinlogPosition(admin);

        for (const profile of profiles) {
          const { changes } = await scanBetween(uri, start, end, db, profile);
          const byTable = new Map<string, RowChange>();
          for (const ch of changes) if (ch.op === 'update') byTable.set(ch.table, ch);
          for (const [i, c] of cases.entries()) {
            const table = `c${i}`;
            const sv = serverValues.get(table);
            const change = byTable.get(table);
            for (const image of ['before', 'after'] as const) {
              const base = { server: version, profile, type: c.type, caseName: c.name, image };
              if (!sv) {
                cells.push({ ...base, verdict: 'unreadable', serverValue: '', readerValue: null, readerJsType: '', note: 'harness: case could not be written' });
                continue;
              }
              const server = sv[image];
              const shown = server.isNull ? 'NULL' : c.kind === 'binary' || c.kind === 'bit' ? `0x${server.hex}` : c.kind === 'text' ? `${JSON.stringify(server.text)} (utf8mb4 0x${server.hex})` : c.kind === 'enum' || c.kind === 'set' ? JSON.stringify(server.text) : server.text;
              const img = change?.[image];
              if (!img || !('v' in img)) {
                cells.push({ ...base, verdict: 'unreadable', serverValue: clip(shown), readerValue: null, readerJsType: '', note: 'no row event was emitted for this table' });
                continue;
              }
              const value = img.v;
              const result = classify(c.kind, value, server);
              const d = describeReaderValue(value);
              cells.push({
                ...base,
                verdict: result.verdict,
                serverValue: clip(shown),
                readerValue: clip(d.text),
                readerJsType: d.jsType,
                ...(result.note ? { note: result.note } : {}),
              });
            }
          }
        }
      } finally {
        await reader.end();
        for (const w of writers.values()) await w.end();
      }
    });
    expect(harnessErrors).toEqual([]);
  }, 180_000);

  it('has a result for every case, profile and image, and no blank evidence', () => {
    // Written first, so the report can quote it even when an assertion below fails.
    const file = writeEvidence(`precision-${version}.json`, { environment, cells, harnessErrors }, secretsOf(uri));
    expect(file).toContain(`precision-${version}`);
    expect(cells.length).toBe(cases.length * profiles.length * 2);
    const keys = new Set(cells.map((c) => `${c.profile}|${c.type}|${c.caseName}|${c.image}`));
    expect(keys.size).toBe(cells.length);
    for (const cell of cells) {
      if (cell.verdict === 'lossy' || cell.verdict === 'unreadable') {
        expect(cell.serverValue, `${cell.type} / ${cell.caseName}`).not.toBe('');
        expect(cell.readerValue ?? cell.note, `${cell.type} / ${cell.caseName}`).toBeTruthy();
      }
    }
    console.log(
      `${version}: ` +
        profiles.map((p) => `${p}: ${['exact', 'lossy', 'unreadable'].map((v) => `${v}=${cells.filter((c) => c.profile === p && c.verdict === v).length}`).join(' ')}`).join(' | '),
    );
  });

  it('gives the same strict TIMESTAMP text whatever time zone the writer used', async () => {
    await withDatabase(uri, async ({ admin, db }) => {
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v TIMESTAMP(6))`);
      const a = await openSession(uri, { timeZone: '+00:00' });
      const b = await openSession(uri, { timeZone: '-04:00' });
      try {
        await a.query(`INSERT INTO ${db}.t VALUES (1, '2024-06-01 12:00:00.5'), (2, '2024-06-01 12:00:00.5')`);
        const start = await getBinlogPosition(admin);
        await a.query(`UPDATE ${db}.t SET v = '2024-06-02 00:00:00.25' WHERE id = 1`);
        await b.query(`UPDATE ${db}.t SET v = '2024-06-01 20:00:00.25' WHERE id = 2`);
        const end = await getBinlogPosition(admin);
        const { changes } = await scanBetween(uri, start, end, db, 'strict');
        const afters = changes.map((c) => c.after?.v);
        expect(afters).toEqual(['2024-06-02 00:00:00.250000', '2024-06-02 00:00:00.250000']);
      } finally {
        await a.end();
        await b.end();
      }
    });
  });
});
