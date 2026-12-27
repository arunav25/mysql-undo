import type { ConnectionOptions } from 'node:tls';
import type { ApplyOptions, ApplyResult } from './apply/types.js';
import type { UndoErrorCode } from './errors.js';
import type { Conflict, Plan, PlanWarning } from './plan/types.js';
import type { ApplyReason } from './apply/types.js';

/** Public types. They may still change before version 1.0. */
export interface CreateUndoOptions {
  /** mysql://user:password@host:port/database. Held in private fields only. */
  uri: string;
  /** Memory limit for one find() or plan() call, in bytes. Default 268435456 (256 MiB). Minimum 1048576 (1 MiB). */
  maxMemoryBytes?: number;
  /** TLS settings (mysql2 `ssl`). Default off. */
  tls?: boolean | ConnectionOptions;
  /** Needed for a caching_sha2_password user without TLS. Insecure on an untrusted network. Default false. */
  allowPublicKeyRetrieval?: boolean;
  /** Deadline for one find() or plan() call. Default 120000. */
  timeoutMs?: number;
}

export interface FindOptions {
  /**
   * `name` or `schema.name`. The schema defaults to the database in the URI.
   * Omitted: every table of the URI database that has row events in the range (all-tables mode, see docs/SDK.md).
   */
  table?: string;
  /** A duration (`30s`, `10m`, `2h`, `1d`) or a Date in the past. */
  since: string | Date;
  /** All-tables mode only. More tables with row events than this is an ArgumentError. Integer 1 to 500, default 50. */
  maxTables?: number;
}

/** A table that all-tables find could not prove safe. It is reported, never skipped. */
export interface RefusedTable {
  schema: string;
  table: string;
  code: UndoErrorCode;
  message: string;
  hint?: string;
  /** Ids of transactions withheld from the result because they touched this table. */
  withheld: string[];
}

export type DoctorStatus = 'pass' | 'warn' | 'fail' | 'unknown';
export type DoctorCheckId =
  | 'log_bin'
  | 'binlog_format'
  | 'binlog_row_image'
  | 'binlog_transaction_compression'
  | 'binlog_row_value_options'
  | 'binlog_error_action'
  | 'retention'
  | 'priv_replication_client'
  | 'priv_replication_slave'
  | 'priv_select'
  | 'priv_write'
  | 'tls';

export interface DoctorCheck {
  id: DoctorCheckId;
  kind: 'setting' | 'privilege' | 'advice';
  /** `find`: needed to list and plan. `apply`: needed only by apply. */
  needed: 'find' | 'apply' | 'advice';
  status: DoctorStatus;
  found: string;
  expected: string;
  /** Statements or config lines for an administrator. Printed, never run. */
  fix?: string[];
  note?: string;
}

export interface DoctorResult {
  /** No check has the status `fail`. */
  ok: boolean;
  serverVersion: string;
  /** CURRENT_USER(). */
  account: string;
  /** The database of the URI. */
  schema: string | null;
  checks: DoctorCheck[];
}

export interface PlanCheck {
  /** Offline and live checks passed. `apply` repeats them under row locks. */
  ok: boolean;
  reasons: ApplyReason[];
  conflicts: Conflict[];
  warnings: PlanWarning[];
}

export interface Undo {
  find(options: FindOptions): Promise<FindResult>;
  /**
   * Builds undo SQL, conflicts, warnings and refusals for the changes of a find() result. Reads the database, writes nothing.
   * Needs SELECT on the tables, REPLICATION CLIENT and REPLICATION SLAVE.
   */
  plan(changes: FindResult): Promise<AppliablePlan>;
  /** Checks the server and the setup the way the CLI `doctor` shows them. Reads only. */
  doctor(): Promise<DoctorResult>;
  /**
   * The offline check and the early live check of apply, without locks and without a write session.
   * Shows what apply would refuse now. A passing result proves nothing: apply checks again under row locks.
   */
  checkPlan(plan: Plan): Promise<PlanCheck>;
  /**
   * Restores every row of the plan in one transaction, or changes nothing. This is the only call that writes to the database.
   * Use it for a plan read with parsePlan(); a plan from plan() has its own `apply()`.
   * Needs INSERT, UPDATE and DELETE on the plan tables, as well as the privileges of plan().
   * Throws ApplyRefusedError (nothing written), ApplyFailedError (rolled back) or ApplyOutcomeUnknownError (COMMIT was sent, result unknown).
   */
  apply(plan: Plan, options?: ApplyOptions): Promise<ApplyResult>;
  /** Idempotent. Aborts a find() that is running. */
  close(): Promise<void>;
}

/** A plan made by `plan()`. `apply` is not enumerable, so serializePlan and JSON output are unchanged. */
export interface AppliablePlan extends Plan {
  apply(options?: ApplyOptions): Promise<ApplyResult>;
}

export interface BinlogPosition {
  file: string;
  position: number;
}

/**
 * Encoding of a column value:
 *  - NULL: null
 *  - TINYINT to INT, FLOAT, DOUBLE: number
 *  - YEAR: number, 0 for 0000
 *  - ENUM: number, the stored index (1..members; 0 is refused)
 *  - SET: decimal string of the stored bit mask
 *  - BIGINT: decimal string
 *  - DECIMAL: string with its scale
 *  - DATE, DATETIME, TIMESTAMP, TIME: string as MySQL prints it (TIMESTAMP in UTC), zero dates kept
 *  - BIT, BINARY, VARBINARY, BLOB: Buffer
 *  - CHAR, TEXT: string when the charset is utf8mb4, utf8mb3 or ascii and the bytes are valid UTF-8,
 *    otherwise a Buffer of the stored bytes (written as `_<charset> X'..'`)
 *  - JSON: string
 */
export type CellValue = null | string | number | Buffer;
export type Row = Record<string, CellValue>;

export interface FindResult {
  /** Oldest first. */
  transactions: Transaction[];
  /** False when the window starts before the oldest retained binary log. */
  complete: boolean;
  incompleteReason?: 'window-starts-before-oldest-log';
  oldestLogStartedAt?: string;
  window: { since: string; cutoff: string; start: BinlogPosition; end: BinlogPosition; serverTime: string };
  tables: TableInfo[];
  warnings: string[];
  /** All-tables mode only (possibly empty). Tables that could not be proven safe, with the transactions withheld. */
  refusedTables?: RefusedTable[];
}

export interface Transaction {
  /** `${file}:${startPos}-${endPos}`. startPos is the position after the BEGIN event. */
  id: string;
  /** ISO time of the BEGIN event, whole seconds. */
  time: string;
  start: BinlogPosition;
  end: BinlogPosition;
  counts: Array<{ schema: string; table: string; insert: number; update: number; delete: number }>;
  /** In binlog order, all tables of the transaction. */
  changes: RowChange[];
  /** Columns whose values are not proven exact. Non-empty means apply must refuse. */
  unproven: UnprovenColumn[];
  sideEffects: { triggers: string[]; cascadingForeignKeys: string[] };
  /** Only when the server logged Rows_query. Client text, not trusted. */
  clientText?: { text: string; trust: 'untrusted-client-text' };
}

export interface RowChange {
  schema: string;
  table: string;
  op: 'insert' | 'update' | 'delete';
  before: Row | null;
  after: Row | null;
}

export interface TableInfo {
  schema: string;
  table: string;
  engine: string;
  columns: ColumnInfo[];
  primaryKey: string[];
  /** SHA-256 (hex) of the definition: engine, CREATE_TIME, columns and indexes. plan() compares it with the table as it is then. */
  fingerprint?: string;
  /** Every unique index, PRIMARY first. */
  uniqueKeys?: UniqueKey[];
}

export interface UniqueKey {
  name: string;
  /** In index order. Empty entries are functional parts. */
  columns: string[];
  /** Any column of the index can be NULL. */
  nullable: boolean;
  /** Any part indexes only a prefix of its column. */
  prefix: boolean;
  /** Any part is an expression. */
  expression: boolean;
}

export interface ColumnInfo {
  name: string;
  type: string;
  dataType: string;
  charset: string | null;
  nullable: boolean;
  generated: boolean;
  exactness: 'exact' | 'unproven';
  reason?: string;
  collation?: string | null;
  generationExpression?: string | null;
}

export interface UnprovenColumn {
  schema: string;
  table: string;
  column: string;
  scope: 'column' | 'value';
  reason: string;
  rows: number;
}

export type { ApplyOptions, ApplyResult, ApplyReason, ApplyReasonCode } from './apply/types.js';
export type {
  Plan,
  PlanOperation,
  Conflict,
  ConflictKind,
  Refusal,
  RefusalCode,
  PlanWarning,
  PlanStats,
  PlanSource,
} from './plan/types.js';
