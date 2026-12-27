import { PrivilegeError, UndoError, type UndoErrorCode } from '../errors.js';

/** Documented in `--help` and docs/CLI.md. */
export const ExitCode = {
  ok: 0,
  nothingFound: 1,
  refused: 2,
  usage: 3,
  connection: 4,
  unknown: 5,
} as const;
export type ExitCode = (typeof ExitCode)[keyof typeof ExitCode];

/** Every error code of the SDK has an entry. A new code in src/errors.ts fails the typecheck here. */
export const EXIT_BY_CODE: Record<UndoErrorCode, ExitCode> = {
  ARGUMENT: 3,
  CONNECT: 4,
  AUTH: 4,
  PRIVILEGE: 4,
  TABLE_NOT_VISIBLE: 4,
  CLOSED: 2,
  BINLOG_DISABLED: 2,
  BINLOG_FORMAT: 2,
  ROW_IMAGE: 2,
  PURGED_LOGS: 2,
  UNDECODABLE_EVENT: 2,
  STATEMENT_FORMAT: 2,
  SCHEMA_CHANGED: 2,
  UNSUPPORTED_ENGINE: 2,
  MEMORY_LIMIT: 2,
  TIMEOUT: 2,
  READER: 2,
  INTERNAL: 2,
  PLAN_FILE: 2,
  APPLY_REFUSED: 2,
  APPLY_FAILED: 2,
  APPLY_OUTCOME_UNKNOWN: 5,
};

/** `in-apply`: `undo.apply` was entered. An error we cannot name there could have come after COMMIT. */
export function exitFor(err: unknown, phase: 'before-apply' | 'in-apply'): ExitCode {
  if (err instanceof PrivilegeError) return 4;
  if (err instanceof UndoError) return EXIT_BY_CODE[err.code];
  return phase === 'in-apply' ? 5 : 2;
}

export const EXIT_TEXT: ReadonlyArray<[ExitCode, string]> = [
  [0, 'success (a listing, a written plan, an applied undo, a doctor without failures)'],
  [1, 'nothing found (not proof that nothing changed)'],
  [2, 'refused, or a conflict, or the undo could not be proven safe'],
  [3, 'usage error'],
  [4, 'connection, login or privilege error'],
  [5, 'unknown outcome: apply may or may not have committed. Check before retrying'],
];
