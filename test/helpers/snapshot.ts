// Exact textual snapshot of a table. Values are compared as hex of the stored bytes,
// plus text for readability, plus a server-side checksum. Never as JS numbers or dates.
import type { RowDataPacket } from 'mysql2/promise';
import type { Connection as Conn } from 'mysql2/promise';

export interface TableSnapshot {
  columns: string[];
  /** One string per column: `NULL`, or `text|HEX(bytes)` (hex only for binary-like types). Ordered by primary key. */
  rows: string[][];
  checksum: string;
}

const BINARY_LIKE = new Set(['binary', 'varbinary', 'tinyblob', 'blob', 'mediumblob', 'longblob', 'bit', 'geometry']);

export async function describeColumns(c: Conn, db: string, table: string) {
  const [cols] = await c.query<RowDataPacket[]>(
    `SELECT COLUMN_NAME AS name, DATA_TYPE AS type, COLUMN_TYPE AS columnType, GENERATION_EXPRESSION AS genExpr
       FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? ORDER BY ORDINAL_POSITION`,
    [db, table],
  );
  const [pk] = await c.query<RowDataPacket[]>(
    `SELECT COLUMN_NAME AS name FROM information_schema.KEY_COLUMN_USAGE
      WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND CONSTRAINT_NAME = 'PRIMARY' ORDER BY ORDINAL_POSITION`,
    [db, table],
  );
  return {
    columns: cols.map((r) => ({
      name: String(r.name),
      type: String(r.type).toLowerCase(),
      columnType: String(r.columnType),
      generated: String(r.genExpr ?? '') !== '',
    })),
    primaryKey: pk.map((r) => String(r.name)),
  };
}

export async function snapshotTable(c: Conn, db: string, table: string): Promise<TableSnapshot> {
  const { columns, primaryKey } = await describeColumns(c, db, table);
  const q = (n: string) => c.escapeId(n);
  const select = columns.map((col, i) => {
    const id = q(col.name);
    const hex = col.type === 'bit' ? `HEX(${id} + 0)` : `HEX(CAST(${id} AS BINARY))`;
    const text = BINARY_LIKE.has(col.type) ? `''` : `CAST(${id} AS CHAR)`;
    // The index, mask or year as a number tells index 0 from the empty label. JSON_TYPE tells 2 from 2.0 and DECIMAL from DOUBLE.
    const extra = ['enum', 'set', 'year'].includes(col.type) ? `, '|', CAST(${id} + 0 AS CHAR)` : col.type === 'json' ? `, '|', JSON_TYPE(${id})` : '';
    return `IF(${id} IS NULL, 'NULL', CONCAT(${text}, '|', ${hex}${extra})) AS ${q(`c${i}`)}`;
  });
  const order = (primaryKey.length ? primaryKey : columns.map((x) => x.name)).map(q).join(', ');
  const [rows] = await c.query<RowDataPacket[]>(`SELECT ${select.join(', ')} FROM ${q(db)}.${q(table)} ORDER BY ${order}`);
  const [sum] = await c.query<RowDataPacket[]>(`CHECKSUM TABLE ${q(db)}.${q(table)}`);
  return {
    columns: columns.map((x) => x.name),
    rows: rows.map((r) => columns.map((_, i) => String(r[`c${i}`]))),
    checksum: String(sum[0]?.Checksum),
  };
}

/** Lists differences. An empty list means identical. */
export function diffSnapshots(a: TableSnapshot, b: TableSnapshot): string[] {
  const out: string[] = [];
  if (a.columns.join(',') !== b.columns.join(',')) out.push(`columns differ: ${a.columns} vs ${b.columns}`);
  if (a.rows.length !== b.rows.length) out.push(`row count ${a.rows.length} vs ${b.rows.length}`);
  const n = Math.min(a.rows.length, b.rows.length);
  for (let r = 0; r < n; r++) {
    const ra = a.rows[r] as string[];
    const rb = b.rows[r] as string[];
    for (let i = 0; i < Math.max(ra.length, rb.length); i++) {
      if (ra[i] !== rb[i]) out.push(`row ${r} column ${a.columns[i] ?? i}: ${ra[i]} vs ${rb[i]}`);
    }
  }
  if (a.checksum !== b.checksum) out.push(`checksum ${a.checksum} vs ${b.checksum}`);
  return out;
}
