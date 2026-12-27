// The end-to-end measure: for every type case, damage a row, read it, restore it, and compare the table
// with its snapshot. A reader-level "exact" is not enough: this shows what an undo would really do.
import { describe, expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { openSession } from '../../spike/reader/connection.js';
import { allCases } from '../../spike/precision/cases.js';
import { writeEvidence } from '../../spike/precision/evidence.js';
import { secretsOf } from '../../spike/safety/redact.js';
import { ReaderRefusal, type DecodeProfile, type RowChange, type Conn } from '../../spike/reader/types.js';
import { restoreFromBeforeImages } from '../../spike/restore/restore.js';
import { diffSnapshots, snapshotTable, type TableSnapshot } from '../../spike/restore/snapshot.js';
import { getBinlogPosition, scanBetween, withDatabase } from './helpers.js';

const profiles: DecodeProfile[] = ['default', 'strict', 'strict-utf8mb4'];
const cases = allCases();

interface Result {
  profile: DecodeProfile;
  type: string;
  caseName: string;
  result: 'exact' | 'different' | 'refused' | 'failed';
  detail?: string;
}

describe.each(servers)('MySQL $version: restore every type case and compare with the snapshot', ({ version, uri }) => {
  it('records, per case and profile, whether the restored table equals its snapshot', async () => {
    const results: Result[] = [];
    await withDatabase(uri, async ({ admin, reg, db }) => {
      const writers = new Map<string, Conn>();
      const snapshots = new Map<number, TableSnapshot>();
      const harness: string[] = [];
      try {
        const start = await getBinlogPosition(admin);
        for (const [i, c] of cases.entries()) {
          try {
            await admin.query(`CREATE TABLE ${db}.c${i} (id INT PRIMARY KEY, v ${c.def})`);
            const tz = c.timeZone ?? '+00:00';
            let w = writers.get(tz);
            if (!w) {
              w = await openSession(uri, { timeZone: tz, sqlMode: '' });
              writers.set(tz, w);
            }
            await w.query(`INSERT INTO ${db}.c${i} (id, v) VALUES (1, ${c.before})`);
            snapshots.set(i, await snapshotTable(admin, db, `c${i}`));
            await w.query(`UPDATE ${db}.c${i} SET v = ${c.after} WHERE id = 1`);
          } catch (err) {
            harness.push(`${c.type} / ${c.name}: ${(err as Error).message}`);
          }
        }
        // Rows go back to the "after" state between profiles, so every profile restores from the same damage.
        const damaged = new Map<number, TableSnapshot>();
        for (const i of snapshots.keys()) damaged.set(i, await snapshotTable(admin, db, `c${i}`));
        const end = await getBinlogPosition(admin);

        for (const profile of profiles) {
          const { changes } = await scanBetween(uri, start, end, db, profile);
          const byTable = new Map<string, RowChange[]>();
          for (const ch of changes) if (ch.op === 'update') byTable.set(ch.table, [...(byTable.get(ch.table) ?? []), ch]);
          for (const [i, c] of cases.entries()) {
            const base = { profile, type: c.type, caseName: c.name };
            const snap = snapshots.get(i);
            if (!snap) {
              results.push({ ...base, result: 'failed', detail: 'harness: case could not be written' });
              continue;
            }
            const session = await openSession(uri, { timeZone: '+00:00', sqlMode: '' });
            try {
              await restoreFromBeforeImages(session, reg, db, `c${i}`, byTable.get(`c${i}`) ?? [], profile);
              const diff = diffSnapshots(snap, await snapshotTable(admin, db, `c${i}`));
              results.push(diff.length === 0 ? { ...base, result: 'exact' } : { ...base, result: 'different', detail: diff.join('; ').slice(0, 400) });
            } catch (err) {
              results.push({
                ...base,
                result: err instanceof ReaderRefusal ? 'refused' : 'failed',
                detail: String((err as Error).message).slice(0, 300),
              });
            }
            // Put the damaged state back for the next profile (the restore may have changed it).
            const d = damaged.get(i);
            if (d) {
              const after = await snapshotTable(admin, db, `c${i}`);
              if (diffSnapshots(d, after).length > 0) {
                const w = writers.get(c.timeZone ?? '+00:00');
                await w?.query(`UPDATE ${db}.c${i} SET v = ${c.after} WHERE id = 1`);
              }
            }
            await session.end();
          }
        }
      } finally {
        for (const w of writers.values()) await w.end();
      }
      expect(harness).toEqual([]);
    });
    writeEvidence(`restore-matrix-${version}.json`, { server: version, results }, secretsOf(uri));
    expect(results).toHaveLength(cases.length * profiles.length);
    console.log(version, profiles.map((p) => `${p}: ${(['exact', 'different', 'refused', 'failed'] as const).map((r) => `${r}=${results.filter((x) => x.profile === p && x.result === r).length}`).join(' ')}`).join(' | '));
  }, 180_000);
});
