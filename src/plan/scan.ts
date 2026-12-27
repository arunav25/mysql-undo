import type { Conn } from '../db/session.js';
import { listLogs, readStopsClean } from '../db/settings.js';
import { PrivilegeError, PurgedLogsError, UndecodableEventError } from '../errors.js';
import type { MemoryMeter } from '../memory.js';
import type { BinlogPosition } from '../types.js';
import { fileIndex, fmtPos, indexScan } from '../window/index-scan.js';

export type DdlEvidence = { kind: 'clean' } | { kind: 'ddl'; at: string[] } | { kind: 'unproven'; reason: string };

/**
 * Evidence that no DDL touched the table between `from` (where find stopped) and `to`.
 * Anything that stops the scan from proving it is reported as 'unproven', never as clean.
 */
export async function scanDdl(
  c: Conn,
  table: { schema: string; table: string },
  from: BinlogPosition,
  to: BinlogPosition,
  meter: MemoryMeter,
): Promise<DdlEvidence> {
  try {
    const files = (await listLogs(c)).filter((f) => fileIndex(f) >= fileIndex(from.file) && fileIndex(f) <= fileIndex(to.file));
    if (files[0] !== from.file) return { kind: 'unproven', reason: `binary log ${from.file} is no longer available` };
    const scan = await indexScan(c, files, to, table, meter, {
      refuseCompression: true,
      ddlOnly: true,
      from: from.position,
      countCreateTable: true,
      stopsClean: await readStopsClean(c),
    });
    const ddl = scan.sightings.filter((s) => s.kind === 'ddl');
    return ddl.length > 0 ? { kind: 'ddl', at: ddl.map((s) => fmtPos(s.at)) } : { kind: 'clean' };
  } catch (err) {
    if (err instanceof PurgedLogsError) return { kind: 'unproven', reason: `binary log ${err.file} was purged` };
    if (err instanceof UndecodableEventError) return { kind: 'unproven', reason: `${err.message}` };
    if (err instanceof PrivilegeError) return { kind: 'unproven', reason: `the user lacks ${err.grant}` };
    throw err;
  }
}
