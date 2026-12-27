import type { RowDataPacket } from 'mysql2/promise';
import { ReaderRefusal, type BinlogPosition, type Conn } from './types.js';

/** 'binlog.000012' -> 12. Throws when there is no numeric suffix. */
export function parseFileIndex(file: string): number {
  const m = /\.(\d+)$/.exec(file);
  if (!m?.[1]) throw new ReaderRefusal('reader-error', `Cannot read a file index from "${file}"`);
  return Number(m[1]);
}

export function comparePositions(a: BinlogPosition, b: BinlogPosition): -1 | 0 | 1 {
  const fa = parseFileIndex(a.file);
  const fb = parseFileIndex(b.file);
  if (fa !== fb) return fa < fb ? -1 : 1;
  if (a.position === b.position) return 0;
  return a.position < b.position ? -1 : 1;
}

/** Which statement answered, recorded as evidence. */
export interface PositionResult extends BinlogPosition {
  command: 'SHOW BINARY LOG STATUS' | 'SHOW MASTER STATUS';
}

/** Tries the 8.4 command first, then the 8.0 one. Position is where the next event will be written. */
export async function getBinlogPosition(c: Conn): Promise<PositionResult> {
  const commands = ['SHOW BINARY LOG STATUS', 'SHOW MASTER STATUS'] as const;
  const errors: string[] = [];
  for (const command of commands) {
    try {
      const [rows] = await c.query<RowDataPacket[]>(command);
      const row = rows[0];
      if (!row) throw new ReaderRefusal('no-binlog', 'Binary logging is off on this server; there is nothing to read');
      return { command, file: String(row.File), position: Number(row.Position) };
    } catch (err) {
      const e = err as { errno?: number; code?: string };
      if (err instanceof ReaderRefusal) throw err;
      if (e.errno === 1227 || e.code === 'ER_SPECIFIC_ACCESS_DENIED_ERROR') {
        throw new ReaderRefusal('privilege', 'The user needs REPLICATION CLIENT to read the binlog position');
      }
      errors.push(`${command}: errno ${e.errno ?? '?'}`);
    }
  }
  throw new ReaderRefusal(
    'position-unavailable',
    `Could not read the binlog position: neither statement is accepted (${errors.join('; ')})`,
  );
}
