import type { BinlogPosition, CellValue, Row } from '../types.js';

export interface PlanOperation {
  /** Execution order, 0-based. */
  seq: number;
  /** What the undo statement does. */
  kind: 'delete' | 'insert' | 'update';
  schema: string;
  table: string;
  /** Identity of the row when the statement runs (its current key). Empty without a usable key. */
  key: Record<string, CellValue>;
  keyColumns: string[];
  /** Image to write (insert, update). Null for delete. */
  target: Row | null;
  /** Image the row must hold now (delete, update). Null for insert. */
  expect: Row | null;
  /** Ids of the transactions that touched the row. */
  transactions: string[];
}

export type ConflictKind = 'value-changed' | 'row-missing' | 'key-taken';

export interface Conflict {
  kind: ConflictKind;
  schema: string;
  table: string;
  key: Record<string, CellValue>;
  /** Columns that differ (value-changed). */
  columns?: string[];
  /** Unique index that is held (key-taken). */
  index?: string;
  message: string;
}

export type RefusalCode =
  | 'no-usable-key'
  | 'schema-changed'
  | 'schema-unproven'
  | 'unproven-column'
  | 'non-transactional-table'
  | 'unorderable-key-change'
  | 'unsupported-input'
  | 'unprovable-unique-index'
  | 'unsupported-identifier'
  | 'unsupported-value';

export interface Refusal {
  code: RefusalCode;
  schema: string;
  table: string;
  columns?: string[];
  reason: string;
}

export interface PlanWarning {
  code: 'trigger' | 'cascading-fk' | 'window-incomplete' | 'find-warning' | 'stale-plan' | 'partial-transaction';
  schema?: string;
  table?: string;
  names?: string[];
  message: string;
}

export interface PlanStats {
  transactions: number;
  rows: { insert: number; update: number; delete: number };
  skipped: { unchanged: number; insertedThenDeleted: number };
}

export interface PlanSource {
  /** Never a host, user or URI. */
  serverVersion: string;
  serverId: number;
  /** @@server_uuid. apply refuses a plan made on another server. */
  serverUuid: string;
  findWindow: { start: BinlogPosition; end: BinlogPosition };
  /** The binlog was scanned for DDL on the tables from the find end up to here. apply scans from here on. */
  scannedUntil: BinlogPosition | null;
  transactionIds: string[];
  tables: Array<{ schema: string; table: string; fingerprint: string | null; keyColumns: string[] | null }>;
  /** Server clock, ISO. */
  plannedAt: string;
}

export interface Plan {
  readonly formatVersion: 3;
  /** Runnable only when `applicable`. Otherwise every line is a comment. */
  readonly sql: string;
  /** No refusals and no conflicts. */
  readonly applicable: boolean;
  readonly operations: readonly PlanOperation[];
  readonly conflicts: readonly Conflict[];
  readonly refusals: readonly Refusal[];
  readonly warnings: readonly PlanWarning[];
  readonly stats: PlanStats;
  readonly source: PlanSource;
}

/** A plan read from a file. Its `sql` is for reading only. */
export type ParsedPlan = Plan;
