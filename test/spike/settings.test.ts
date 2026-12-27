import { randomBytes } from 'node:crypto';
import { afterAll, describe, expect, it } from 'vitest';
import type { RowDataPacket } from 'mysql2/promise';
import { servers } from '../helpers/servers.js';
import { openSession, parseUri } from '../../spike/reader/connection.js';
import { getBinlogPosition as positionOf } from '../../spike/reader/position.js';
import { toRefusal } from '../../spike/safety/redact.js';
import { ReaderRefusal, type Conn, type RowChange } from '../../spike/reader/types.js';
import { getBinlogPosition, scanBetween, withDatabase } from './helpers.js';
import { ProbeLog, errorInfo } from './probe-log.js';

type Outcome = 'ok' | 'refused' | 'silent-skip' | 'wrong-data';

interface Run {
  outcome: Outcome;
  code?: string;
  message?: string;
  emitted: number;
  updateRowEventsOnServer: number;
  sample?: unknown;
}

/** Runs a bad UPDATE with the given session settings and compares what the reader emits with the server. */
async function badUpdate(uri: string, variables: Record<string, string>, update: string, options: { allowPartial?: boolean } = {}): Promise<Run> {
  return withDatabase(uri, async ({ admin, db }) => {
    await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, n INT, doc JSON, name VARCHAR(20), note TEXT)`);
    await admin.query(`INSERT INTO ${db}.t VALUES (1, 1, '{"a": 1, "b": [1, 2]}', 'x', 'tx'), (2, 2, '{"a": 2, "b": [3]}', 'y', 'ty'), (3, 3, '{"a": 3}', 'z', 'tz')`);
    const writer = await openSession(uri, { sqlMode: '', variables });
    try {
      const start = await getBinlogPosition(admin);
      await writer.query(update.replaceAll('{t}', `${db}.t`));
      const end = await getBinlogPosition(admin);
      // What the server holds, as seen through SHOW BINLOG EVENTS (the ground truth that events exist).
      const [events] = await admin.query<RowDataPacket[]>('SHOW BINLOG EVENTS IN ? FROM ?', [start.file, start.position]);
      const inRange = events.filter((e) => Number(e.End_log_pos) <= end.position || e.Log_name !== end.file);
      const serverUpdateEvents = inRange.filter((e) => e.Event_type === 'Update_rows' || e.Event_type === 'Update_rows_partial').length;
      const payloads = inRange.filter((e) => e.Event_type === 'Transaction_payload').length;
      const base = { updateRowEventsOnServer: serverUpdateEvents + payloads };
      try {
        const { changes, scan } = await scanBetween(uri, start, end, db, 'strict', { unsafeAllowPartialImages: options.allowPartial ?? false });
        const first: RowChange | undefined = changes[0];
        if (scan.emitted === 0) return { ...base, outcome: 'silent-skip', emitted: 0 };
        const nulls = Object.entries(first?.before ?? {}).filter(([, v]) => v === null).map(([k]) => k);
        // Compare each emitted before-image with what the table held before the UPDATE (known values above).
        const wrong = changes.some((c) => c.before?.name !== ({ 1: 'x', 2: 'y', 3: 'z' } as Record<number, string>)[Number(c.before?.id)]);
        return { ...base, outcome: wrong ? 'wrong-data' : 'ok', emitted: scan.emitted, sample: { before: first?.before, nullColumnsInBeforeImage: nulls } };
      } catch (err) {
        const r = err instanceof ReaderRefusal ? err : toRefusal(err, []);
        return { ...base, outcome: 'refused', code: r.code, message: r.detail.slice(0, 300), emitted: 0 };
      }
    } finally {
      await writer.end();
    }
  });
}

describe.each(servers)('MySQL $version: settings that change event contents', ({ version, uri }) => {
  const log = new ProbeLog('settings', version, uri);
  const secrets: string[] = [];
  afterAll(() => log.flush(secrets));

  it('baseline: default settings are read exactly', async () => {
    const run = await badUpdate(uri, {}, `UPDATE {t} SET name = 'oops', n = 0`);
    log.set('baseline', run);
    expect(run.outcome).toBe('ok');
    expect(run.emitted).toBe(3);
  });

  it('binlog_transaction_compression=ON: refused, never silent', async () => {
    const run = await badUpdate(uri, { binlog_transaction_compression: 'ON' }, `UPDATE {t} SET name = 'oops'`);
    log.set('transactionCompression', run);
    expect(run.updateRowEventsOnServer).toBeGreaterThan(0);
    expect(run.outcome).toBe('refused');
    expect(run.code).toBe('unsupported-event');
  });

  it('binlog_row_value_options=PARTIAL_JSON: never silent', async () => {
    const withMinimal = await badUpdate(uri, { binlog_row_value_options: "'PARTIAL_JSON'", binlog_row_image: 'MINIMAL' }, `UPDATE {t} SET doc = JSON_SET(doc, '$.a', 99)`);
    const withFull = await badUpdate(uri, { binlog_row_value_options: "'PARTIAL_JSON'" }, `UPDATE {t} SET doc = JSON_SET(doc, '$.a', 99)`);
    log.set('partialJson', { withRowImageMinimal: withMinimal, withRowImageFull: withFull });
    expect(['refused']).toContain(withMinimal.outcome);
    // With the FULL image the server does not write partial JSON: events are normal and must be exact.
    expect(['ok', 'refused']).toContain(withFull.outcome);
  });

  it('binlog_row_image=MINIMAL and NOBLOB: refused by the reader guard; without the guard the data is wrong', async () => {
    const minimal = await badUpdate(uri, { binlog_row_image: 'MINIMAL' }, `UPDATE {t} SET name = 'oops'`);
    const noblob = await badUpdate(uri, { binlog_row_image: 'NOBLOB' }, `UPDATE {t} SET name = 'oops'`);
    // Harness only: what zongji returns when nobody checks the bitmaps.
    const unguarded = await badUpdate(uri, { binlog_row_image: 'MINIMAL' }, `UPDATE {t} SET name = 'oops'`, { allowPartial: true });
    log.set('rowImage', { minimal, noblob, unguardedMinimal: unguarded });
    expect(minimal).toMatchObject({ outcome: 'refused', code: 'row-image-not-full' });
    expect(noblob).toMatchObject({ outcome: 'refused', code: 'row-image-not-full' });
    expect(unguarded.outcome).toBe('wrong-data');
  });

  it('binlog_row_metadata cannot be set per session, so FULL was not tested', async () => {
    const c = await openSession(uri);
    try {
      const [[row]] = await c.query<RowDataPacket[]>('SELECT @@binlog_row_metadata AS m');
      let result: unknown;
      try {
        await c.query("SET SESSION binlog_row_metadata = 'FULL'");
        result = { verdict: 'settable-per-session' };
      } catch (err) {
        result = { verdict: 'not-tested', ...errorInfo(err) };
      }
      log.set('rowMetadata', { current: row?.m, setSession: result });
      expect(row?.m).toBe('MINIMAL');
      expect(result).toMatchObject({ verdict: 'not-tested' });
    } finally {
      await c.end();
    }
  });

  it('reads TableMap metadata: with MINIMAL there are no column names; the reader takes them from information_schema', async () => {
    await withDatabase(uri, async ({ admin, db }) => {
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, e ENUM('a,b', 'it''s', '😀'), name VARCHAR(5))`);
      const [[col]] = await admin.query<RowDataPacket[]>(
        `SELECT COLUMN_TYPE AS ct, CHARACTER_SET_NAME AS cs FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = 't' AND COLUMN_NAME = 'e'`,
        [db],
      );
      const [[show]] = await admin.query<RowDataPacket[]>(`SHOW CREATE TABLE ${db}.t`);
      log.set('enumMetadataSource', {
        informationSchemaColumnType: col?.ct,
        informationSchemaCharset: col?.cs,
        showCreateTable: String(show?.['Create Table']).split('\n').find((l) => l.includes('enum')),
      });
      expect(col?.ct).toBeTruthy();
    });
  });

  describe('privileges', () => {
    interface Combo {
      name: string;
      grants: string[];
      tableSelect: boolean;
    }
    const combos: Combo[] = [
      { name: 'no privileges', grants: [], tableSelect: false },
      { name: 'REPLICATION CLIENT', grants: ['REPLICATION CLIENT'], tableSelect: false },
      { name: 'REPLICATION SLAVE', grants: ['REPLICATION SLAVE'], tableSelect: false },
      { name: 'REPLICATION SLAVE + REPLICATION CLIENT', grants: ['REPLICATION SLAVE', 'REPLICATION CLIENT'], tableSelect: false },
      { name: 'REPLICATION SLAVE + REPLICATION CLIENT + SELECT on the table', grants: ['REPLICATION SLAVE', 'REPLICATION CLIENT'], tableSelect: true },
    ];

    it('records what each privilege set allows', async () => {
      const results: Record<string, unknown> = {};
      await withDatabase(uri, async ({ admin, db }) => {
        await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, v INT)`);
        await admin.query(`INSERT INTO ${db}.t VALUES (1,1),(2,2)`);
        const base = parseUri(uri);
        for (const [i, combo] of combos.entries()) {
          const user = `spike_u${randomBytes(6).toString('hex')}${i}`;
          const password = randomBytes(12).toString('hex');
          secrets.push(password);
          await admin.query('CREATE USER ?@? IDENTIFIED BY ?', [user, '%', password]);
          try {
            for (const g of combo.grants) await admin.query(`GRANT ${g} ON *.* TO ?@?`, [user, '%']);
            if (combo.tableSelect) await admin.query(`GRANT SELECT ON ${admin.escapeId(db)}.* TO ?@?`, [user, '%']);
            const start = await getBinlogPosition(admin);
            await admin.query(`UPDATE ${db}.t SET v = v + 1`);
            const end = await getBinlogPosition(admin);

            const probe: Record<string, unknown> = {};
            const asUser = `mysql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${base.host}:${base.port}`;
            // First, as a normal client would connect: a new caching_sha2_password user, no TLS.
            if (i === 0) {
              try {
                (await openSession(asUser)).destroy();
                probe.plainLogin = { ok: true };
              } catch (err) {
                probe.plainLogin = { ok: false, ...(err instanceof ReaderRefusal ? { code: err.code, message: err.detail.slice(0, 200) } : errorInfo(err)) };
              }
            }
            let c: Conn | undefined;
            try {
              c = await openSession(asUser, {}, { allowPublicKeyRetrieval: true });
              try {
                probe.positionCommand = { ok: true, ...(await positionOf(c)) };
              } catch (err) {
                probe.positionCommand = { ok: false, ...(err instanceof ReaderRefusal ? { code: err.code, message: err.detail } : errorInfo(err)) };
              }
              for (const sql of ['SHOW BINARY LOGS', 'SHOW BINLOG EVENTS IN ? LIMIT 1']) {
                try {
                  await c.query(sql, [start.file]);
                  probe[sql] = { ok: true };
                } catch (err) {
                  probe[sql] = { ok: false, ...errorInfo(err) };
                }
              }
              const [cols] = await c.query<RowDataPacket[]>('SELECT COUNT(*) AS n FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?', [db, 't']);
              probe.informationSchemaColumnRows = Number(cols[0]?.n);
            } catch (err) {
              probe.login = errorInfo(err);
            } finally {
              await c?.end();
            }

            try {
              const { scan } = await scanBetween(asUser, start, end, db, 'strict', { allowPublicKeyRetrieval: true });
              probe.replicationRead = { ok: true, emitted: scan.emitted };
            } catch (err) {
              probe.replicationRead = { ok: false, refusal: err instanceof ReaderRefusal ? err.code : 'error', ...(err instanceof ReaderRefusal ? { message: err.detail.slice(0, 300) } : errorInfo(err)) };
            }
            results[combo.name] = probe;
          } finally {
            await admin.query('DROP USER IF EXISTS ?@?', [user, '%']);
          }
        }
      });
      log.set('privileges', results);
      const full = results['REPLICATION SLAVE + REPLICATION CLIENT + SELECT on the table'] as { replicationRead: { ok: boolean } };
      expect(full.replicationRead.ok).toBe(true);
    }, 90_000);
  });
});
