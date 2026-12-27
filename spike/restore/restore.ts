// SPIKE ONLY. This is not the future `apply`: it has no conflict check and takes no row locks.
// It writes only to databases created by this run (SpikeRegistry).
import type { ResultSetHeader } from 'mysql2/promise';
import { ReaderRefusal, type Conn, type DecodeProfile, type RowChange } from '../reader/types.js';
import type { SpikeRegistry } from '../safety/registry.js';
import { describeColumns } from './snapshot.js';

const MAX_ROWS = 5_000;

/** Applies before-images of UPDATE changes in reverse event order, in one transaction. */
export async function restoreFromBeforeImages(
  c: Conn,
  reg: SpikeRegistry,
  db: string,
  table: string,
  changes: readonly RowChange[],
  /** 'default' hands parsed JSON values to the driver, as a caller of zongji would; the others pass JSON text. */
  profile: DecodeProfile = 'strict',
): Promise<{ restored: number }> {
  reg.assertOwned(db);
  if (changes.length > MAX_ROWS) throw new ReaderRefusal('restore-guard', `Spike restore is limited to ${MAX_ROWS} rows`);
  const { columns, primaryKey } = await describeColumns(c, db, table);
  if (primaryKey.length === 0) throw new ReaderRefusal('restore-guard', `Refusing to restore ${db}.${table}: no primary key`);
  const q = (n: string) => c.escapeId(n);
  // Primary key columns are set too: the bad UPDATE may have changed them. The row is found by its after-image key.
  const writable = columns.filter((x) => !x.generated);
  const set = writable.map((x) => `${q(x.name)} = ${x.type === 'json' ? 'CAST(? AS JSON)' : '?'}`).join(', ');
  const where = primaryKey.map((k) => `${q(k)} = ?`).join(' AND ');
  const sql = `UPDATE ${q(db)}.${q(table)} SET ${set} WHERE ${where}`;

  await c.query('START TRANSACTION');
  try {
    let restored = 0;
    for (const change of [...changes].reverse()) {
      if (change.op !== 'update' || change.table !== table || change.schema !== db || !change.before || !change.after) continue;
      const bind = (name: string) => {
        const v = change.before?.[name];
        if (v === undefined) {
          throw new ReaderRefusal('restore-guard', `Refusing: the reader gave no value for column ${name}`);
        }
        // A parsed JSON value is serialised; objects must never reach the driver's own expansion.
        if (profile === 'default' && v !== null && columns.find((x) => x.name === name)?.type === 'json') return JSON.stringify(v);
        // The driver prints -0 as 0. The sign of a zero is part of the stored value.
        if (Object.is(v, -0)) return '-0';
        return v;
      };
      // The key of the row as it is now is the after-image's key.
      const keyNow = primaryKey.map((k) => change.after?.[k]);
      const values = [...writable.map((x) => bind(x.name)), ...keyNow];
      const [res] = await c.query<ResultSetHeader>(sql, values);
      if (res.affectedRows !== 1 && res.affectedRows !== 0) {
        throw new ReaderRefusal('restore-count-mismatch', `Restore statement changed ${res.affectedRows} rows, expected 1; rolled back`);
      }
      // affectedRows is 0 when the row already holds the before-image (with the default client flags). Count matches via info.
      const found = /Rows matched: (\d+)/.exec((res as unknown as { info?: string }).info ?? '');
      if (!found || Number(found[1]) !== 1) {
        throw new ReaderRefusal('restore-count-mismatch', `Restore statement matched ${found?.[1] ?? '?'} rows, expected 1; rolled back`);
      }
      restored += 1;
    }
    await c.query('COMMIT');
    return { restored };
  } catch (err) {
    await c.query('ROLLBACK');
    throw err;
  }
}
