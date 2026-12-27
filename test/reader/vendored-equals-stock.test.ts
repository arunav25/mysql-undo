// The vendored zongji with every option off must read exactly what the pinned release reads, and the new options must
// change the five types they are meant for and nothing else. Real binlog, MySQL 8.0 and 8.4.
import { randomInt } from 'node:crypto';
import StockZongJi from '@vlasky/zongji';
import type { RowDataPacket } from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import VendoredZongJi from '../../vendor/zongji/index.js';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';

type Rows = Array<Record<string, unknown>>;

async function readRows(Ctor: new (dsn: never, patch?: never) => InstanceType<typeof StockZongJi>, uri: string, db: string, file: string, from: number, to: number, patch?: object): Promise<Rows> {
  const u = new URL(uri);
  const rows: Rows = [];
  const zj = patch ? new Ctor({ host: u.hostname, port: Number(u.port), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
    charset: 'UTF8MB4_UNICODE_CI', dateStrings: true, timezone: 'Z', jsonStrings: true, decimalNumbers: false } as never, patch as never)
    : new Ctor({ host: u.hostname, port: Number(u.port), user: decodeURIComponent(u.username), password: decodeURIComponent(u.password),
    charset: 'UTF8MB4_UNICODE_CI', dateStrings: true, timezone: 'Z', jsonStrings: true, decimalNumbers: false } as never);
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('timeout')), 20_000);
    zj.on('error', (e: unknown) => reject(e instanceof Error ? e : new Error(String(e))));
    zj.on('binlog', (evt: unknown) => {
      const e = evt as { getTypeName(): string; nextPosition: number; rows?: Rows };
      if (e.getTypeName() === 'WriteRows') rows.push(...(e.rows ?? []));
      if (e.nextPosition >= to) zj.stop();
    });
    zj.on('stopped', () => {
      clearTimeout(timer);
      resolve();
    });
    zj.start({ serverId: randomInt(1_000_000_000, 4_000_000_000), filename: file, position: from, includeSchema: { [db]: true } } as never);
  });
  return rows;
}

const COLUMNS = `id INT PRIMARY KEY, i8 TINYINT, u8 TINYINT UNSIGNED, i24 MEDIUMINT, big BIGINT, ubig BIGINT UNSIGNED,
  dec65 DECIMAL(65,30), f FLOAT, d DOUBLE, b64 BIT(64), bin BINARY(8), vb VARBINARY(20), bl BLOB,
  dt DATETIME(6), ts TIMESTAMP(6) NULL, dd DATE, tm TIME(6),
  e ENUM('a','b'), s SET('x','y'), y YEAR, j JSON, tx TEXT CHARACTER SET utf8mb4, l1 VARCHAR(9) CHARACTER SET latin1`;
const ROW = `(1, -128, 255, -8388608, -9223372036854775808, 18446744073709551615, 12345678901234567890123456789012345.123456789012345678901234567890,
  1.5, 1.7976931348623157e308, b'1111111111111111111111111111111111111111111111111111111111111111', 'ab', 0x00ff00, 0xfffe00,
  '9999-12-31 23:59:59.999999', '2038-01-19 03:14:07.999999', '1000-01-01', '-838:59:59.000000', 'b', 'x,y', 2155, '{"a": [1, 2.5]}', 'héllo 😀', CONVERT(0x636166e9 USING latin1))`;

describe.each(servers)('MySQL $version: vendored zongji', ({ uri }) => {
  it('equals the pinned release with the options off, and differs only in ENUM, SET, YEAR, JSON and text with them on', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (${COLUMNS}) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      await admin.query("SET SESSION sql_mode = ''");
      const [s0] = await admin.query<RowDataPacket[]>('SHOW BINARY LOG STATUS').catch(() => admin.query<RowDataPacket[]>('SHOW MASTER STATUS'));
      const file = String(s0[0]?.File);
      const from = Number(s0[0]?.Position);
      await admin.query(`INSERT INTO ${db}.t VALUES ${ROW}, (2, 0, 0, 0, 0, 0, 0, 0, 0, b'0', '', '', '', '0000-00-00 00:00:00', NULL, '0000-00-00', '00:00:00', 'a', '', 0, 'null', '', ''), (3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`);
      const [s1] = await admin.query<RowDataPacket[]>('SHOW BINARY LOG STATUS').catch(() => admin.query<RowDataPacket[]>('SHOW MASTER STATUS'));
      const to = Number(s1[0]?.Position);

      const stock = await readRows(StockZongJi as never, uri, db, file, from, to);
      const off = await readRows(VendoredZongJi as never, uri, db, file, from, to);
      const offExplicit = await readRows(VendoredZongJi as never, uri, db, file, from, to, { rawValues: {} });
      const on = await readRows(VendoredZongJi as never, uri, db, file, from, to, { rawValues: { enumSet: true, year: true, text: true, json: true } });
      expect(stock).toHaveLength(3);
      expect(off).toEqual(stock);
      expect(offExplicit).toEqual(stock);

      const changed = new Set(['e', 's', 'y', 'j', 'tx', 'l1']);
      for (const [i, row] of stock.entries()) {
        for (const [col, value] of Object.entries(row)) {
          if (!changed.has(col)) expect(on[i]?.[col], `${col} of row ${row.id}`).toEqual(value);
        }
      }
      // What the options do: the stored index, mask, year, bytes and document.
      expect(on[0]).toMatchObject({ e: 2, s: '3', y: 2155, tx: Buffer.from('héllo 😀'), l1: Buffer.from([0x63, 0x61, 0x66, 0xe9]) });
      expect(Buffer.isBuffer(on[0]?.j)).toBe(true);
      expect(on[1]).toMatchObject({ e: 1, s: '0', y: 0, tx: Buffer.alloc(0), l1: Buffer.alloc(0) });
      expect(stock[1]?.y).toBe(1900); // the gap this patch closes
      expect(on[2]).toMatchObject({ e: null, s: null, y: null, j: null, tx: null, l1: null });
    });
  });
});
