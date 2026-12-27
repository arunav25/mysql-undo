import type { RowDataPacket } from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';

const COLUMNS = `
  id INT PRIMARY KEY,
  i8 TINYINT, u8 TINYINT UNSIGNED, i16 SMALLINT, i24 MEDIUMINT, i32 INT, u32 INT UNSIGNED,
  big BIGINT, ubig BIGINT UNSIGNED,
  dec65 DECIMAL(65,30), dec2 DECIMAL(10,2),
  f FLOAT, d DOUBLE,
  b64 BIT(64), bin8 BINARY(8), vbin VARBINARY(100), blb LONGBLOB,
  txt TEXT, vc VARCHAR(100) CHARACTER SET utf8mb4,
  dt DATETIME(6), ts TIMESTAMP(6) NULL, dte DATE, tm TIME(6), yr YEAR,
  en ENUM('a','b','c'), st SET('x','y','z'), js JSON`;
const NAMES = ['i8', 'u8', 'i16', 'i24', 'i32', 'u32', 'big', 'ubig', 'dec65', 'dec2', 'f', 'd', 'b64', 'bin8', 'vbin', 'blb', 'txt', 'vc', 'dt', 'ts', 'dte', 'tm', 'yr', 'en', 'st', 'js'];
// Columns that are still refused as a whole. JSON is proven per value, see types-json.test.ts.
const UNPROVEN_TYPES = new Set<string>([]);
const NUMERIC_CODE = new Set(['en', 'st', 'yr']);

const ROWS = [
  `(1, -128, 255, -32768, -8388608, -2147483648, 4294967295, -9223372036854775808, 18446744073709551615,
    '12345678901234567890123456789012345.123456789012345678901234567890', '-99999999.99', 1.5, 1.7976931348623157e308,
    b'1111111111111111111111111111111111111111111111111111111111111111', 'ab', 0x00ff00, REPEAT('x', 70000),
    'héllo 😀 世界', 'emoji 😀', '9999-12-31 23:59:59.999999', '2038-01-19 08:44:07.999999', '9999-12-31', '-838:59:59.000000', 2155,
    'c', 'x,z', '{"a": 1, "b": [1, 2, 3]}')`,
  `(2, 127, 0, 32767, 8388607, 2147483647, 0, 9007199254740993, 9007199254740993,
    '0.000000000000000000000000000001', '0.01', -0.25, 5e-324,
    b'1', 'abcdefgh', '', 0xfffe00, '', '', '1000-01-01 00:00:00.000001', '1970-01-02 10:00:00.000001', '1000-01-01', '838:59:59.999999', 1901,
    'a', '', '[]')`,
  `(3, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)`,
  `(4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, -0e0, -0e0, b'0', '', '', '', '', '', '0000-00-00 00:00:00.000000', NULL, '0000-00-00', '00:00:00.000000', 2000, 'b', 'y,z', 'null')`,
];

function sqlText(col: string) {
  return `CAST(${col} AS CHAR) AS ${col}_t, HEX(${col}) AS ${col}_h, CAST(${col}+0 AS CHAR) AS ${col}_n`;
}

describe.each(servers)('MySQL $version: value types', ({ uri }) => {
  it('every type matches the server exactly, or is flagged as unproven', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query("SET SESSION sql_mode = ''");
      await admin.query(`CREATE TABLE ${db}.v (${COLUMNS}) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
      const since = await env.cleanWindow();
      await admin.query("SET SESSION time_zone = '+05:30'");
      await admin.query(`INSERT INTO ${db}.v VALUES ${ROWS.join(',')}`);
      await admin.query("SET SESSION time_zone = '-05:00'");
      await admin.query(`UPDATE ${db}.v SET ts = '2024-06-01 12:00:00.123456' WHERE id = 2`);
      await admin.query("SET SESSION time_zone = '+00:00'");

      const res = await env.undo().find({ table: 'v', since });
      expect(res.transactions).toHaveLength(2);
      const insert = res.transactions[0]?.changes ?? [];
      expect(insert).toHaveLength(4);

      const [server] = await admin.query<RowDataPacket[]>(
        `SELECT id, ${NAMES.map(sqlText).join(', ')} FROM ${db}.v ORDER BY id`,
      );
      // The update changed ts of row 2. Compare the insert image with a fresh read of every other column.
      const flagged = new Set(res.transactions.flatMap((t) => t.unproven.map((u) => `${u.column}`)));
      let compared = 0;
      for (const change of insert) {
        const s = server.find((r) => Number(r.id) === change.after?.id);
        expect(s).toBeDefined();
        for (const name of NAMES) {
          if (name === 'ts' && change.after?.id === 2) continue; // changed by the update
          const got = change.after?.[name];
          const text = s?.[`${name}_t`] as string | null;
          const hex = s?.[`${name}_h`] as string | null;
          let equal: boolean;
          if (got === null || got === undefined) equal = text === null;
          else if (name === 'b64') equal = Buffer.isBuffer(got) && BigInt(`0x${got.toString('hex')}`) === BigInt(`0x${hex}`);
          else if (Buffer.isBuffer(got)) equal = got.toString('hex').toUpperCase() === hex;
          else if (name === 'txt' || name === 'vc') equal = Buffer.from(got as string).toString('hex').toUpperCase() === hex;
          else if (NUMERIC_CODE.has(name)) equal = String(got) === (s?.[`${name}_n`] as string);
          else if (name === 'f' || name === 'd') equal = Object.is(got, Number(text));
          else equal = String(got) === text;
          compared += 1;
          if (!equal) {
            // A difference is allowed only for a column that is flagged as unproven.
            expect(flagged.has(name), `${name} of row ${change.after?.id} differs (${String(got)} vs ${text}) and is not flagged`).toBe(true);
          }
          if (!UNPROVEN_TYPES.has(name)) {
            expect(equal, `${name} of row ${change.after?.id}: ${String(got)} vs ${text}`).toBe(true);
          }
        }
      }
      expect(compared).toBe(4 * NAMES.length - 1);
      expect(insert[0]?.after?.ts).toBe('2038-01-19 03:14:07.999999');
      expect(insert[0]?.after?.big).toBe('-9223372036854775808');
      expect(insert[0]?.after?.ubig).toBe('18446744073709551615');
      expect(insert[1]?.after?.big).toBe('9007199254740993');
      expect(insert[0]?.after?.dec65).toBe('12345678901234567890123456789012345.123456789012345678901234567890');
      expect(Object.is(insert[3]?.after?.d, -0)).toBe(true);
      expect((insert[0]?.after?.blb as Buffer).length).toBe(70000);
      expect(insert[3]?.after?.dt).toBe('0000-00-00 00:00:00.000000');
      // ts: UTC text of 2024-06-01 12:00:00.123456 at -05:00, after the update.
      expect(res.transactions[1]?.changes[0]?.after?.ts).toBe('2024-06-01 17:00:00.123456');
      expect(res.transactions[1]?.changes[0]?.before?.ts).toBe('1970-01-02 04:30:00.000001');
      // Columns that are not proven exact are named. Plain types are never flagged.
      const names = new Set(res.transactions.flatMap((t) => t.unproven.map((u) => u.column)));
      // Every JSON value of this table is proven exact. Row 4 (enum index) is exact too.
      expect(names.has('js')).toBe(false);
      for (const n of ['en', 'st', 'yr', 'js', 'big', 'dec65', 'blb', 'dt', 'ts', 'b64', 'vc', 'txt']) expect(names.has(n)).toBe(false);
      expect(insert[0]?.after?.js).toBe('{"a": 1, "b": [1, 2, 3]}');
      expect(insert[0]?.after?.en).toBe(3);
      expect(insert[0]?.after?.st).toBe('5');
      expect(insert[0]?.after?.yr).toBe(2155);
    });
  });
});
