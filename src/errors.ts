import { inspect } from 'node:util';
import type { ApplyReason } from './apply/types.js';
import type { Conflict } from './plan/types.js';

export type UndoErrorCode =
  | 'ARGUMENT'
  | 'CLOSED'
  | 'CONNECT'
  | 'AUTH'
  | 'PRIVILEGE'
  | 'TABLE_NOT_VISIBLE'
  | 'BINLOG_DISABLED'
  | 'BINLOG_FORMAT'
  | 'ROW_IMAGE'
  | 'PURGED_LOGS'
  | 'UNDECODABLE_EVENT'
  | 'STATEMENT_FORMAT'
  | 'SCHEMA_CHANGED'
  | 'UNSUPPORTED_ENGINE'
  | 'MEMORY_LIMIT'
  | 'TIMEOUT'
  | 'READER'
  | 'PLAN_FILE'
  | 'APPLY_REFUSED'
  | 'APPLY_FAILED'
  | 'APPLY_OUTCOME_UNKNOWN'
  | 'INTERNAL';

/**
 * Base class of every error the SDK throws on purpose.
 * Messages are built from our own text plus redacted driver text. They never hold a password or a URI.
 */
export class UndoError extends Error {
  readonly code: UndoErrorCode;
  readonly hint: string | undefined;

  constructor(code: UndoErrorCode, message: string, hint?: string, cause?: Error) {
    super(message, cause ? { cause } : undefined);
    this.name = new.target.name;
    this.code = code;
    this.hint = hint;
  }

  toJSON(): { name: string; code: UndoErrorCode; message: string; hint: string | undefined } {
    return { name: this.name, code: this.code, message: this.message, hint: this.hint };
  }

  [inspect.custom](): string {
    return `${this.name} [${this.code}]: ${this.message}${this.hint ? ` (${this.hint})` : ''}`;
  }
}

export class ArgumentError extends UndoError {
  constructor(message: string, hint?: string) {
    super('ARGUMENT', message, hint);
  }
}
export class ClosedError extends UndoError {
  constructor() {
    super('CLOSED', 'This Undo object is closed', 'Call createUndo() again');
  }
}
export class ConnectError extends UndoError {
  constructor(message: string, cause?: Error) {
    super('CONNECT', message, 'Check the host, the port and that the server is running', cause);
  }
}
export class AuthError extends UndoError {
  constructor(message: string, hint?: string, cause?: Error) {
    super('AUTH', message, hint, cause);
  }
}
export class PrivilegeError extends UndoError {
  readonly grant: string;
  constructor(grant: string, hint?: string) {
    super(
      'PRIVILEGE',
      `The user lacks ${grant}`,
      hint ??
        (grant === 'SELECT'
          ? 'GRANT SELECT ON the table to this user'
          : grant === 'INSERT' || grant === 'UPDATE' || grant === 'DELETE'
            ? `GRANT INSERT, UPDATE, DELETE ON the plan tables to this user`
            : 'GRANT REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO this user'),
    );
    this.grant = grant;
  }
}
export class TableNotVisibleError extends UndoError {
  constructor(schema: string, table: string) {
    super(
      'TABLE_NOT_VISIBLE',
      `No such table ${schema}.${table}, or the user has no privilege on it`,
      `GRANT SELECT ON \`${schema}\`.\`${table}\` TO this user`,
    );
  }
}
export class BinlogDisabledError extends UndoError {
  constructor() {
    super('BINLOG_DISABLED', 'Binary logging is off, so there is nothing to read', 'Enable log_bin and restart the server');
  }
}
export class BinlogFormatError extends UndoError {
  readonly setting: string;
  readonly value: string;
  constructor(value: string) {
    super('BINLOG_FORMAT', `binlog_format is ${value}; mysql-undo needs ROW`, "SET GLOBAL binlog_format = 'ROW'");
    this.setting = 'binlog_format';
    this.value = value;
  }
}
export class RowImageError extends UndoError {
  constructor(message: string, hint = "SET GLOBAL binlog_row_image = 'FULL'") {
    super('ROW_IMAGE', message, hint);
  }
}
export class PurgedLogsError extends UndoError {
  readonly file: string;
  constructor(file: string) {
    super('PURGED_LOGS', `Binary log ${file} was purged while reading`, 'Retry with a shorter window');
    this.file = file;
  }
}
export class UndecodableEventError extends UndoError {
  readonly eventType: string;
  readonly position: string;
  /**
   * `table`: the event concerns one table (a rollback or an unfinished group that touched it). `find` in all-tables mode
   * then refuses that table only. `range`: the whole range is unreadable.
   */
  readonly scope: 'range' | 'table';
  constructor(eventType: string, position: string, message: string, scope: 'range' | 'table' = 'range') {
    super('UNDECODABLE_EVENT', `${message} (${eventType} at ${position}). Nothing is returned`, 'Use a window that starts after this event');
    this.eventType = eventType;
    this.position = position;
    this.scope = scope;
  }
}
export class StatementFormatError extends UndoError {
  readonly position: string;
  constructor(position: string) {
    super('STATEMENT_FORMAT', `Statement-format DML at ${position}; its row changes are not in the log`, 'Use a window that starts after it');
    this.position = position;
  }
}
export class SchemaChangedError extends UndoError {
  readonly table: string;
  readonly positions: string[];
  constructor(table: string, positions: string[], detail = 'was changed by DDL inside the window') {
    super('SCHEMA_CHANGED', `${table} ${detail} (at ${positions.join(', ')})`, 'Use a window that starts after the migration');
    this.table = table;
    this.positions = positions;
  }
}
export class UnsupportedEngineError extends UndoError {
  readonly table: string;
  readonly engine: string;
  constructor(table: string, engine: string) {
    super('UNSUPPORTED_ENGINE', `Only InnoDB tables are supported; ${table} uses ${engine}`);
    this.table = table;
    this.engine = engine;
  }
}
export class MemoryLimitError extends UndoError {
  readonly limitBytes: number;
  readonly observedBytes: number;
  readonly position: string;
  constructor(limitBytes: number, observedBytes: number, position: string, hint = 'Use a narrower `since`, or raise maxMemoryBytes') {
    const mib = (n: number) => (n / 1048576).toFixed(1);
    super(
      'MEMORY_LIMIT',
      `The result would need about ${mib(observedBytes)} MiB, above maxMemoryBytes (${mib(limitBytes)} MiB), at ${position}`,
      hint,
    );
    this.limitBytes = limitBytes;
    this.observedBytes = observedBytes;
    this.position = position;
  }
}
export class TimeoutError extends UndoError {
  constructor(ms: number, op: 'find' | 'plan' | 'doctor' | 'checkPlan' = 'find') {
    super(
      'TIMEOUT',
      `${op}() did not finish within ${ms} ms`,
      op === 'find' ? 'Use a narrower `since`, or raise timeoutMs' : op === 'plan' ? 'Select fewer transactions, or raise timeoutMs' : 'Raise timeoutMs',
    );
  }
}
export class ReaderError extends UndoError {
  constructor(message: string, cause?: Error) {
    super('READER', message, undefined, cause);
  }
}

export type PlanFileErrorKind = 'malformed' | 'checksum' | 'version' | 'too-large' | 'exists' | 'write';
export class PlanFileError extends UndoError {
  readonly kind: PlanFileErrorKind;
  /** The file the error is about, when there is one. Set by the writers. */
  readonly path: string | undefined;
  constructor(kind: PlanFileErrorKind, message: string, path?: string) {
    super('PLAN_FILE', message);
    this.kind = kind;
    this.path = path;
  }
}

/** apply() wrote nothing: the plan or the database state did not pass a check. */
export class ApplyRefusedError extends UndoError {
  readonly reasons: ApplyReason[];
  readonly conflicts: Conflict[];
  constructor(reasons: ApplyReason[], conflicts: Conflict[] = []) {
    const shown = reasons.slice(0, 5).map((r) => r.message);
    const more = reasons.length > shown.length ? [`and ${reasons.length - shown.length} more`] : [];
    super(
      'APPLY_REFUSED',
      `Apply refused. Nothing was written. ${[...shown, ...more].join(' | ')}`,
      conflicts.length > 0 ? 'The data changed since the plan was made. Run find() and plan() again' : 'Fix the reason, or make a new plan',
    );
    this.reasons = reasons;
    this.conflicts = conflicts;
  }
}

/** apply() failed before COMMIT was sent. The transaction was rolled back, or the server rolls it back. */
export class ApplyFailedError extends UndoError {
  readonly writesStarted: boolean;
  /** `confirmed`: ROLLBACK was acknowledged. `by-server`: the connection ended, so the server rolls the transaction back. */
  readonly rollback: 'confirmed' | 'by-server';
  readonly table: string | undefined;
  readonly key: string | undefined;
  constructor(
    message: string,
    opts: { writesStarted: boolean; rollback: 'confirmed' | 'by-server'; table?: string; key?: string; cause?: Error },
  ) {
    super(
      'APPLY_FAILED',
      opts.rollback === 'confirmed'
        ? `${message} The transaction was rolled back; every table is unchanged. AUTO_INCREMENT counters may have advanced.`
        : `${message} The connection ended before the rollback was confirmed. The server rolls the transaction back, so the tables should be unchanged; verify with find().`,
      'Nothing was committed. Fix the cause and make a new plan if the data changed',
      opts.cause,
    );
    this.writesStarted = opts.writesStarted;
    this.rollback = opts.rollback;
    this.table = opts.table;
    this.key = opts.key;
  }
}

/** The connection ended after COMMIT was sent. The changes may or may not be committed. Never a success, never a failure. */
export class ApplyOutcomeUnknownError extends UndoError {
  readonly errno: number | undefined;
  constructor(detail: string, errno?: number, cause?: Error) {
    super(
      'APPLY_OUTCOME_UNKNOWN',
      `The outcome is unknown: ${detail} COMMIT had been sent. The changes may or may not be committed.`,
      'Run find() and plan() again and compare the tables before any retry. Do not apply this plan again until you know',
      cause,
    );
    this.errno = errno;
  }
}
