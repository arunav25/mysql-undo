import type { PlanWarning } from '../plan/types.js';

/** Hard caps, not options. Checked before any lock is taken. */
export const APPLY_MAX_OPERATIONS = 5_000;
export const APPLY_MAX_LOCK_STATEMENTS = 20_000;
/** innodb_lock_wait_timeout and lock_wait_timeout of the write session, in seconds. */
export const APPLY_LOCK_WAIT_S = 10;
/** How long apply waits for the reply to COMMIT before it gives up and reports `unknown`. */
export const APPLY_COMMIT_WAIT_MS = 60_000;

export interface ApplyOptions {
  /** Deadline until COMMIT is sent. Default: the `timeoutMs` of createUndo. */
  timeoutMs?: number;
}

export interface ApplyResult {
  status: 'committed';
  rows: { insert: number; update: number; delete: number };
  tables: Array<{ schema: string; table: string; insert: number; update: number; delete: number }>;
  serverId: number;
  serverUuid: string;
  /** Triggers on the plan tables. They ran, and may have changed other tables: apply cannot see that. */
  warnings: PlanWarning[];
}

export type ApplyReasonCode =
  | 'not-applicable'
  | 'empty-plan'
  | 'already-applied'
  | 'already-running'
  | 'outcome-unknown-earlier'
  | 'too-many-operations'
  | 'server-mismatch'
  | 'schema-changed'
  | 'schema-unproven'
  | 'key-mismatch'
  | 'column-mismatch'
  | 'unproven-column'
  | 'unsupported-value'
  | 'non-transactional-table'
  | 'no-usable-key'
  | 'unprovable-unique-index'
  | 'cascading-fk'
  | 'fk-metadata-unreadable'
  | 'conflict'
  | 'session-settings'
  | 'lock-budget'
  | 'invalid-plan';

export interface ApplyReason {
  code: ApplyReasonCode;
  schema?: string;
  table?: string;
  message: string;
}

/** Test hooks. Reachable only through createUndoWithHooks, which the package does not export. */
export interface ApplyHooks {
  /** The early live check passed; no lock is taken yet. */
  afterEarlyCheck?: () => Promise<void>;
  /** All locks are held and nothing is decided yet. */
  afterLock?: () => Promise<void>;
  beforeStatement?: (index: number) => Promise<void> | void;
  /** May return another count, to test the count check. */
  afterStatement?: (index: number, matched: number) => Promise<number | void> | number | void;
  /** After the read-back, before the commit mark. */
  beforeCommit?: (conn: { threadId: number; destroy(): void }) => Promise<void> | void;
  /** Replaces the COMMIT dispatch. `send` issues COMMIT and resolves with its reply. */
  commit?: (send: () => Promise<void>, conn: { destroy(): void }) => Promise<void>;
  /** Replaces APPLY_COMMIT_WAIT_MS, so a test does not wait 60 s. */
  commitWaitMs?: number;
  liftDefaults?: { cascadingFk?: boolean };
  /** Runs on the plan copy before any check. For tests that hand-build operations. */
  mutatePlan?: (plan: import('../plan/types.js').Plan) => import('../plan/types.js').Plan;
}
