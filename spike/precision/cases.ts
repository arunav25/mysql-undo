// The type cases. Each case writes a `before` value, then updates the row to an `after` value, so one
// UPDATE row event carries both images. Values are SQL expressions, so the client never converts them.
import type { Kind } from './canon.js';

export interface PrecisionCase {
  /** Type group, for the report. */
  type: string;
  name: string;
  /** Column definition for `v`. */
  def: string;
  kind: Kind;
  /** SQL expressions. */
  before: string;
  after: string;
  /** Writer session time zone. Default '+00:00'. */
  timeZone?: string;
  /** Extra expression that gives the server's hex when the default one is wrong for the kind. */
  hexExpr?: string;
  /** Expression for the server text. Default CAST(v AS CHAR). */
  textExpr?: string;
}

const members = (n: number) => Array.from({ length: n }, (_, i) => `'m${i + 1}'`).join(',');
const allMembers = (n: number) => Array.from({ length: n }, (_, i) => `m${i + 1}`).join(',');
const D65 = '12345678901234567890123456789012345.123456789012345678901234567890';
const N65 = '-99999999999999999999999999999999999.999999999999999999999999999999';

export const cases: PrecisionCase[] = [
  // BIGINT
  { type: 'BIGINT', name: 'signed min to max', def: 'BIGINT', kind: 'int', before: '-9223372036854775808', after: '9223372036854775807' },
  { type: 'BIGINT', name: '2^53+1 and its negative', def: 'BIGINT', kind: 'int', before: '9007199254740993', after: '-9007199254740993' },
  { type: 'BIGINT', name: 'safe edge 2^53-1 to 2^53', def: 'BIGINT', kind: 'int', before: '9007199254740991', after: '9007199254740992' },
  { type: 'BIGINT UNSIGNED', name: 'max to zero', def: 'BIGINT UNSIGNED', kind: 'int', before: '18446744073709551615', after: '0' },
  { type: 'BIGINT UNSIGNED', name: '2^63 and 2^53+1', def: 'BIGINT UNSIGNED', kind: 'int', before: '9223372036854775808', after: '9007199254740993' },
  { type: 'INT', name: 'INT UNSIGNED max', def: 'INT UNSIGNED', kind: 'int', before: '4294967295', after: '0' },
  { type: 'INT', name: 'MEDIUMINT and TINYINT limits', def: 'MEDIUMINT', kind: 'int', before: '-8388608', after: '8388607' },
  // DECIMAL
  { type: 'DECIMAL', name: '65 digits, scale 30', def: 'DECIMAL(65,30)', kind: 'decimal', before: D65, after: N65 },
  { type: 'DECIMAL', name: '65 digits, scale 0', def: 'DECIMAL(65,0)', kind: 'decimal', before: '9'.repeat(65), after: `-${'9'.repeat(65)}` },
  { type: 'DECIMAL', name: 'small with trailing zeros', def: 'DECIMAL(20,10)', kind: 'decimal', before: '1.1000000000', after: '0.0000000001' },
  { type: 'DECIMAL', name: 'DECIMAL(10,2) negative', def: 'DECIMAL(10,2)', kind: 'decimal', before: '-99999999.99', after: '0.10' },
  // JSON
  {
    type: 'JSON',
    name: 'nested, 64-bit integers, decimals, non-BMP',
    def: 'JSON',
    kind: 'json',
    before: `CAST('{"a": 9223372036854775807, "b": [18446744073709551615, 1.5, 12345678901234567890.123456789, -9223372036854775808], "c": {"d": "😀𝒳", "e": [0.1, 1.0e300]}, "f": null}' AS JSON)`,
    after: `CAST('{"a": [9007199254740993, 9007199254740993.5], "b": "9007199254740993", "c": true}' AS JSON)`,
  },
  { type: 'JSON', name: 'integers only: 64-bit limits and non-BMP', def: 'JSON', kind: 'json', before: `CAST('{"a": 9223372036854775807, "b": [18446744073709551615, -9223372036854775808, 9007199254740993], "c": "😀𝒳"}' AS JSON)`, after: `CAST('[0, -1, 1]' AS JSON)` },
  { type: 'JSON', name: 'doubles: 1e300, 0.1, 1.2345678901234567e19', def: 'JSON', kind: 'json', before: `CAST('[1e300, 0.1e0, 1.2345678901234567e19, 1.0e0]' AS JSON)`, after: `CAST('[5e-324]' AS JSON)` },
  { type: 'JSON', name: 'DECIMAL(65,30) inside JSON', def: 'JSON', kind: 'json', before: `JSON_OBJECT('d', CAST('${D65}' AS DECIMAL(65,30)))`, after: `JSON_ARRAY(CAST('${N65}' AS DECIMAL(65,30)))` },
  { type: 'JSON', name: 'JSON null to SQL NULL', def: 'JSON', kind: 'json', before: `CAST('null' AS JSON)`, after: 'NULL' },
  { type: 'JSON', name: 'scalars: integer, string', def: 'JSON', kind: 'json', before: `CAST('9223372036854775807' AS JSON)`, after: `CAST('"9223372036854775807"' AS JSON)` },
  { type: 'JSON', name: 'opaque types: DATETIME and DECIMAL cast into JSON', def: 'JSON', kind: 'json', before: `JSON_OBJECT('t', CAST('2024-01-02 03:04:05.123456' AS DATETIME(6)), 'n', CAST('1.10' AS DECIMAL(5,2)))`, after: `JSON_ARRAY(CAST('2024-01-02' AS DATE), CAST('-12:34:56.5' AS TIME(1)))` },
  // BINARY / BLOB
  { type: 'BINARY', name: 'BINARY(16) short with zero padding', def: 'BINARY(16)', kind: 'binary', before: "X'00ff80'", after: "X'ffffffffffffffffffffffffffffffff'", hexExpr: 'HEX(v)' },
  { type: 'BINARY', name: 'BINARY(4) ending in zero bytes', def: 'BINARY(4)', kind: 'binary', before: "X'ab000000'", after: "X'00000001'", hexExpr: 'HEX(v)' },
  { type: 'BINARY', name: 'VARBINARY non-UTF-8 and trailing zeros', def: 'VARBINARY(32)', kind: 'binary', before: "X'fffe0080c328a0a1'", after: "X'ab0000'", hexExpr: 'HEX(v)' },
  { type: 'BLOB', name: 'BLOB invalid UTF-8', def: 'BLOB', kind: 'binary', before: "X'c328fffe00ff80'", after: "X''", hexExpr: 'HEX(v)' },
  { type: 'BLOB', name: 'LONGBLOB 70000 bytes of 0xff and 0x00', def: 'LONGBLOB', kind: 'binary', before: "REPEAT(X'ff00', 35000)", after: "X'00'", hexExpr: 'HEX(v)' },
  // BIT
  { type: 'BIT', name: 'BIT(64) all ones to one', def: 'BIT(64)', kind: 'bit', before: "X'FFFFFFFFFFFFFFFF'", after: "X'0000000000000001'", hexExpr: "LPAD(HEX(v + 0), 16, '0')" },
  { type: 'BIT', name: 'BIT(64) 2^63 and 2^53+1', def: 'BIT(64)', kind: 'bit', before: "X'8000000000000000'", after: "X'0020000000000001'", hexExpr: "LPAD(HEX(v + 0), 16, '0')" },
  { type: 'BIT', name: 'BIT(1)', def: 'BIT(1)', kind: 'bit', before: "b'1'", after: "b'0'", hexExpr: "LPAD(HEX(v + 0), 2, '0')" },
  { type: 'BIT', name: 'BIT(12)', def: 'BIT(12)', kind: 'bit', before: "b'111111111111'", after: "b'000000000001'", hexExpr: "LPAD(HEX(v + 0), 4, '0')" },
  // ENUM / SET
  { type: 'ENUM', name: "empty-string label to 4-byte label", def: "ENUM('', 'a', 'b ', '😀')", kind: 'enum', before: "''", after: "'😀'" },
  { type: 'ENUM', name: 'index 0 (invalid value stored with sql_mode empty) to label', def: "ENUM('', 'a', 'b')", kind: 'enum', before: "'zzz'", after: "'b'" },
  { type: 'ENUM', name: 'labels with a comma and a quote', def: `ENUM('a,b', 'it''s', 'c')`, kind: 'enum', before: "'a,b'", after: "'it''s'" },
  { type: 'SET', name: 'labels with a comma-free quote', def: `SET('it''s', 'b')`, kind: 'set', before: "'it''s,b'", after: "'b'" },
  { type: 'ENUM', name: '300 members (2-byte index)', def: `ENUM(${members(300)})`, kind: 'enum', before: "'m300'", after: "'m1'" },
  { type: 'SET', name: 'SET(64) first and last', def: `SET(${members(64)})`, kind: 'set', before: "'m1,m64'", after: `'${allMembers(64)}'` },
  { type: 'SET', name: 'SET(33) bit 32 and empty', def: `SET(${members(33)})`, kind: 'set', before: "'m33,m32,m1'", after: "''" },
  { type: 'SET', name: 'SET(8) with a 4-byte label', def: "SET('a','😀','c')", kind: 'set', before: "'a,😀'", after: "'c'" },
  // temporal
  { type: 'DATETIME(6)', name: 'max to min with microseconds', def: 'DATETIME(6)', kind: 'datetime', before: "'9999-12-31 23:59:59.999999'", after: "'1000-01-01 00:00:00.000001'" },
  { type: 'DATETIME(6)', name: 'microseconds, no rounding', def: 'DATETIME(6)', kind: 'datetime', before: "'2024-02-29 12:34:56.123457'", after: "'2024-02-29 12:34:56.000001'" },
  { type: 'DATETIME(6)', name: 'zero date', def: 'DATETIME(6)', kind: 'datetime', before: "'0000-00-00 00:00:00.000000'", after: "'2024-01-01 00:00:00.000000'" },
  { type: 'DATETIME(6)', name: 'zero month and day', def: 'DATETIME(6)', kind: 'datetime', before: "'2024-00-00 10:00:00.5'", after: "'2024-01-00 00:00:00'" },
  { type: 'DATETIME', name: 'DATETIME without fraction', def: 'DATETIME', kind: 'datetime', before: "'1970-01-01 00:00:01'", after: "'2038-01-19 03:14:08'" },
  { type: 'DATE', name: 'DATE extremes', def: 'DATE', kind: 'date', before: "'9999-12-31'", after: "'0001-01-01'" },
  { type: 'DATE', name: 'zero date and partial zero date', def: 'DATE', kind: 'date', before: "'0000-00-00'", after: "'2024-00-15'" },
  { type: 'TIMESTAMP(6)', name: 'America/New_York, ambiguous autumn hour (first)', def: 'TIMESTAMP(6)', kind: 'timestamp', timeZone: 'America/New_York', before: "'2024-11-03 01:30:00.123456'", after: "'2024-03-10 03:00:00.654321'" },
  { type: 'TIMESTAMP(6)', name: 'zone +05:30, 2038 bound', def: 'TIMESTAMP(6)', kind: 'timestamp', timeZone: '+05:30', before: "'2038-01-19 08:44:07.999999'", after: "'1970-01-01 05:30:01.000001'" },
  { type: 'TIMESTAMP(6)', name: 'zone -03:30, ordinary value', def: 'TIMESTAMP(6)', kind: 'timestamp', timeZone: '-03:30', before: "'2024-06-15 12:00:00.000001'", after: "'2024-06-15 12:00:00.999999'" },
  { type: 'TIMESTAMP(6)', name: 'zero timestamp', def: 'TIMESTAMP(6)', kind: 'timestamp', timeZone: 'America/New_York', before: "'0000-00-00 00:00:00.000000'", after: "'2024-01-01 00:00:00.000000'" },
  { type: 'TIMESTAMP', name: 'TIMESTAMP without fraction, Europe/Berlin', def: 'TIMESTAMP', kind: 'timestamp', timeZone: 'Europe/Berlin', before: "'2024-10-27 02:30:00'", after: "'2038-01-19 04:14:07'" },
  { type: 'TIME(6)', name: 'negative extreme to positive extreme', def: 'TIME(6)', kind: 'time', before: "'-838:59:59.999999'", after: "'838:59:59.000001'" },
  { type: 'TIME(6)', name: 'tiny negative', def: 'TIME(6)', kind: 'time', before: "'-00:00:00.000001'", after: "'00:00:00.000000'" },
  { type: 'YEAR', name: 'YEAR 2155 to 0000', def: 'YEAR', kind: 'year', before: "'2155'", after: "'0000'" },
  { type: 'YEAR', name: 'YEAR 1901 to 1900-range 70', def: 'YEAR', kind: 'year', before: "'1901'", after: "'70'" },
  // text
  { type: 'utf8mb4', name: '4-byte characters in VARCHAR', def: 'VARCHAR(40) CHARACTER SET utf8mb4', kind: 'text', before: "'a😀𝒳é\u{10FFFF}'", after: "''", textExpr: 'CAST(v AS CHAR)' },
  { type: 'utf8mb4', name: 'TEXT with 4-byte characters and NUL', def: 'TEXT CHARACTER SET utf8mb4', kind: 'text', before: "CONCAT('x', CHAR(0 USING utf8mb4), '😀')", after: "'plain'" },
  { type: 'utf8mb4', name: 'CHAR(10) with trailing spaces', def: 'CHAR(10) CHARACTER SET utf8mb4', kind: 'text', before: "'ab  '", after: "'😀 '" },
  { type: 'utf8mb4', name: 'collation utf8mb4_0900_as_cs VARCHAR', def: 'VARCHAR(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_as_cs', kind: 'text', before: "'Éa'", after: "'éA'" },
  { type: 'latin1', name: 'bytes above 0x7f, including 0x80-0x9f and undefined 0x81 0x8d', def: 'VARCHAR(20) CHARACTER SET latin1', kind: 'text', before: "CAST(X'e980818d8f909dff41' AS CHAR CHARACTER SET latin1)", after: "CAST(X'a4a5' AS CHAR CHARACTER SET latin1)" },
  { type: 'sjis', name: 'sjis with 0x5c trail byte and 0x5c, 0x7e alone', def: 'VARCHAR(20) CHARACTER SET sjis', kind: 'text', before: "CAST(X'835c5c7e82a0' AS CHAR CHARACTER SET sjis)", after: "CAST(X'b1' AS CHAR CHARACTER SET sjis)" },
  { type: 'cp1251', name: 'cp1251 Cyrillic and 0x98 (undefined)', def: 'VARCHAR(20) CHARACTER SET cp1251', kind: 'text', before: "CAST(X'cff0e8e2e5f2' AS CHAR CHARACTER SET cp1251)", after: "CAST(X'80' AS CHAR CHARACTER SET cp1251)" },
  { type: 'gbk', name: 'gbk with 0x5c trail byte', def: 'VARCHAR(20) CHARACTER SET gbk', kind: 'text', before: "CAST(X'b0a1815c' AS CHAR CHARACTER SET gbk)", after: "CAST(X'41' AS CHAR CHARACTER SET gbk)" },
  { type: 'utf16', name: 'utf16 non-BMP (stored big-endian)', def: 'VARCHAR(10) CHARACTER SET utf16', kind: 'text', before: "'😀a'", after: "'b'" },
  { type: 'utf8mb3', name: 'utf8mb3 accented', def: 'VARCHAR(10) CHARACTER SET utf8mb3', kind: 'text', before: "'éü€'", after: "'a'" },
  // float, double (they decide whether an undo is exact)
  { type: 'DOUBLE', name: 'max and smallest denormal', def: 'DOUBLE', kind: 'float', before: '1.7976931348623157e308', after: '4.9e-324', textExpr: 'CAST(v * 1e0 AS CHAR)' },
  { type: 'DOUBLE', name: 'negative zero and 0.1', def: 'DOUBLE', kind: 'float', before: '-0e0', after: '0.1e0', textExpr: 'CAST(v * 1e0 AS CHAR)' },
  { type: 'FLOAT', name: 'FLOAT max and smallest normal', def: 'FLOAT', kind: 'float', before: '3.4028235e38', after: '1.17549435e-38', textExpr: 'CAST(v * 1e0 AS CHAR)' },
  { type: 'FLOAT', name: 'FLOAT 0.1', def: 'FLOAT', kind: 'float', before: '0.1e0', after: '16777217e0', textExpr: 'CAST(v * 1e0 AS CHAR)' },
];

/** NULL handling: a sample value for the type, used both ways (NULL to value, value to NULL). */
export const nullTypes: Array<{ type: string; def: string; kind: Kind; sample: string; hexExpr?: string }> = [
  { type: 'INT', def: 'INT', kind: 'int', sample: '42' },
  { type: 'BIGINT', def: 'BIGINT', kind: 'int', sample: '9223372036854775807' },
  { type: 'DECIMAL', def: 'DECIMAL(65,30)', kind: 'decimal', sample: D65 },
  { type: 'JSON', def: 'JSON', kind: 'json', sample: `CAST('{"a": 1}' AS JSON)` },
  { type: 'VARBINARY', def: 'VARBINARY(8)', kind: 'binary', sample: "X'ff00'", hexExpr: 'HEX(v)' },
  { type: 'BIT', def: 'BIT(64)', kind: 'bit', sample: "X'FFFFFFFFFFFFFFFF'", hexExpr: "LPAD(HEX(v + 0), 16, '0')" },
  { type: 'ENUM', def: "ENUM('a','b')", kind: 'enum', sample: "'b'" },
  { type: 'SET', def: "SET('a','b')", kind: 'set', sample: "'a,b'" },
  { type: 'DATETIME(6)', def: 'DATETIME(6)', kind: 'datetime', sample: "'2024-01-02 03:04:05.123456'" },
  { type: 'TIMESTAMP(6)', def: 'TIMESTAMP(6) NULL', kind: 'timestamp', sample: "'2024-01-02 03:04:05.123456'" },
  { type: 'utf8mb4', def: 'VARCHAR(10) CHARACTER SET utf8mb4', kind: 'text', sample: "'😀'" },
  { type: 'latin1', def: 'VARCHAR(10) CHARACTER SET latin1', kind: 'text', sample: "CAST(X'e9' AS CHAR CHARACTER SET latin1)" },
  { type: 'DOUBLE', def: 'DOUBLE', kind: 'float', sample: '1.5e0' },
];

export function allCases(): PrecisionCase[] {
  const generated: PrecisionCase[] = nullTypes.flatMap((t) => {
    const base = { type: t.type, def: t.def, kind: t.kind, ...(t.hexExpr ? { hexExpr: t.hexExpr } : {}), ...(t.kind === 'float' ? { textExpr: 'CAST(v * 1e0 AS CHAR)' } : {}) };
    return [
      { ...base, type: `NULL / ${t.type}`, name: 'NULL to value', before: 'NULL', after: t.sample },
      { ...base, type: `NULL / ${t.type}`, name: 'value to NULL', before: t.sample, after: 'NULL' },
    ];
  });
  return [...cases, ...generated];
}
