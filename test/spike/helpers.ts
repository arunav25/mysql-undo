import { SpikeRegistry } from '../../spike/safety/registry.js';
import { openSession } from '../../spike/reader/connection.js';
import { getBinlogPosition } from '../../spike/reader/position.js';
import { scanRange } from '../../spike/reader/zongji-reader.js';
import type { BinlogPosition, Conn, DecodeProfile, RangeScan, RowChange } from '../../spike/reader/types.js';

export interface Env {
  uri: string;
  admin: Conn;
  reg: SpikeRegistry;
}

/** Runs `fn` with a fresh random database; always cleans up. */
export async function withDatabase<T>(uri: string, fn: (env: Env & { db: string }) => Promise<T>): Promise<T> {
  const admin = await openSession(uri, { sqlMode: '' });
  const reg = new SpikeRegistry();
  try {
    const db = await reg.create(admin);
    return await fn({ uri, admin, reg, db });
  } finally {
    await reg.dropAll(admin).catch(() => undefined);
    await admin.end();
  }
}

export async function scanBetween(
  uri: string,
  start: BinlogPosition,
  end: BinlogPosition,
  db: string,
  profile: DecodeProfile = 'strict',
  extra: { unsafeAllowPartialImages?: boolean; allowPublicKeyRetrieval?: boolean } = {},
): Promise<{ changes: RowChange[]; scan: RangeScan }> {
  const changes: RowChange[] = [];
  const scan = await scanRange({
    uri,
    start,
    end,
    profile,
    schemas: new Set([db]),
    onChange: (c) => changes.push(c),
    ...extra,
  });
  return { changes, scan };
}

export { getBinlogPosition };
