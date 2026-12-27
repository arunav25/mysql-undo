// Reader-neutral types. Restore and comparison code depends on these, not on zongji,
// so the reader can be swapped without touching them.
import type mysql from 'mysql2/promise';

export type Conn = mysql.Connection;

/** A position that is always an event boundary. */
export interface BinlogPosition {
  file: string;
  position: number;
}

export type DecodeProfile = 'default' | 'strict' | 'strict-utf8mb4';
// default       : zongji defaults (Date objects, parsed JSON, DECIMAL strings), timezone 'local'.
// strict        : dateStrings, timezone 'Z', jsonStrings, decimalNumbers false.
// strict-utf8mb4: strict plus charset utf8mb4 on zongji's own connections (its metadata query).

export type RowOp = 'insert' | 'update' | 'delete';
export type ReaderValue = string | number | bigint | boolean | Date | Buffer | null | undefined | object;
export type RowImage = Record<string, ReaderValue>;

export interface RowChange {
  op: RowOp;
  schema: string;
  table: string;
  end: BinlogPosition;
  /** Event header seconds * 1000. */
  timestampMs: number;
  before: RowImage | null;
  after: RowImage | null;
}

export interface DdlSighting {
  end: BinlogPosition;
  schema: string;
  sql: string;
}

export interface ScanOptions {
  uri: string; // consumed here only; never stored in results or errors
  start: BinlogPosition;
  end: BinlogPosition;
  profile: DecodeProfile;
  serverId?: number;
  timeoutMs?: number;
  /** Sink filter only. TableMaps of all schemas are still read. */
  schemas?: ReadonlySet<string>;
  /** Synchronous sink: this is the memory bound. */
  onChange: (change: RowChange) => void;
  /** Needed for a new caching_sha2_password user over a connection without TLS. Insecure on a real network. */
  allowPublicKeyRetrieval?: boolean;
  /** Harness-only: do not refuse partial row images. Used to show what zongji returns. */
  unsafeAllowPartialImages?: boolean;
}

export interface RangeScan {
  emitted: number;
  ignoredBeyondEnd: number;
  lastEnd: BinlogPosition | null;
  ddl: DdlSighting[];
  rowsQuery: string[];
  rowEventsSeen: number;
  tableMapsSeen: number;
  eventTimestampsMs: number[];
  serverId: number;
  stoppedBy: 'end-position' | 'empty-range';
}

export type RefusalCode =
  | 'no-binlog'
  | 'position-unavailable'
  | 'privilege'
  | 'connect-failed'
  | 'row-image-not-full'
  | 'unsupported-event'
  | 'unknown-event'
  | 'reader-error'
  | 'timeout'
  | 'stop-failed'
  | 'restore-guard'
  | 'restore-count-mismatch';

export class ReaderRefusal extends Error {
  constructor(
    readonly code: RefusalCode,
    readonly detail: string,
  ) {
    super(`${detail} (${code})`);
    this.name = 'ReaderRefusal';
  }
}
