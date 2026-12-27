// DDL evidence, read through SHOW BINLOG EVENTS. It does not decode rows, so it cannot be
// confused by a table whose schema changed. It needs REPLICATION SLAVE.
import type { RowDataPacket } from 'mysql2/promise';
import { comparePositions, parseFileIndex } from './position.js';
import type { BinlogPosition, Conn, DdlSighting } from './types.js';

const CONTROL = /^(BEGIN|COMMIT|ROLLBACK|SAVEPOINT\b.*|RELEASE\b.*|XA\b.*)$/i;

/** Lists non-transaction-control statements between two positions, across binlog files. */
export async function findDdl(c: Conn, start: BinlogPosition, end: BinlogPosition): Promise<DdlSighting[]> {
  const [logs] = await c.query<RowDataPacket[]>('SHOW BINARY LOGS');
  const files = logs
    .map((l) => String(l.Log_name))
    .filter((f) => parseFileIndex(f) >= parseFileIndex(start.file) && parseFileIndex(f) <= parseFileIndex(end.file));
  const found: DdlSighting[] = [];
  for (const file of files) {
    const from = file === start.file ? start.position : 4;
    let offset = 0;
    for (;;) {
      const [events] = await c.query<RowDataPacket[]>('SHOW BINLOG EVENTS IN ? FROM ? LIMIT ?, 500', [file, from, offset, 500]);
      if (events.length === 0) break;
      offset += events.length;
      for (const e of events) {
        const at: BinlogPosition = { file, position: Number(e.End_log_pos) };
        if (comparePositions(at, end) > 0) return found;
        if (e.Event_type !== 'Query') continue;
        const info = String(e.Info);
        // Info is "use `db`; <sql>" for statements with a default database, else the SQL itself.
        const m = /^use `([^`]*)`; ([\s\S]*)$/.exec(info);
        const sql = m ? (m[2] ?? '') : info;
        if (!CONTROL.test(sql.trim())) found.push({ end: at, schema: m?.[1] ?? '', sql: sql.slice(0, 200) });
      }
    }
  }
  return found;
}
