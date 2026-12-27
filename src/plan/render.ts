import type { ColumnInfo, Row, TableInfo } from '../types.js';
import { quoteIdent, quoteTable } from './ident.js';
import { exactPredicate, literalFor } from './literal.js';
import type { Conflict, PlanOperation, Refusal } from './types.js';

/** Fixed session settings. Strict, so a bad value stops the script; no NO_ZERO_DATE so stored zero dates insert; no NO_BACKSLASH_ESCAPES, ANSI_QUOTES or PIPES_AS_CONCAT. */
export const PLAN_SQL_MODE = 'STRICT_ALL_TABLES,NO_AUTO_VALUE_ON_ZERO,NO_ENGINE_SUBSTITUTION';

export const HEADER = [
  '-- mysql-undo plan. Run it as a whole. The final COMMIT takes effect only if every statement below',
  '-- changed exactly the one row it expected; otherwise the script ends with ROLLBACK. Each statement also',
  '-- changes a row only if all statements before it were counted, so after an error, a deadlock or a lost',
  '-- connection, a client that keeps going (mysql --force, or "source") cannot change any later row.',
  'SET NAMES utf8mb4;',
  "SET SESSION time_zone = '+00:00';",
  `SET SESSION sql_mode = '${PLAN_SQL_MODE}';`,
  'SET @mysql_undo_ok = 0;',
];


/** Counts the statement as verified only if it changed exactly one row; otherwise the SET itself fails (error 1242) and the count stays behind. */
export const GUARD = 'SET @mysql_undo_ok = IF(ROW_COUNT() = 1, @mysql_undo_ok + 1, (SELECT 1 UNION ALL SELECT 2));';

/** COMMIT runs only when the session settings hold and every statement was counted. Always ends with ROLLBACK, which is a no-op after a commit. */
export function footer(statementCount: number): string[] {
  // The server may report sql_mode in another order, so test each flag.
  const modes = PLAN_SQL_MODE.split(',').map((m) => `FIND_IN_SET('${m}', @@session.sql_mode) > 0`);
  const settings = `${modes.join(' AND ')} AND @@session.time_zone = '+00:00'`;
  return [
    `SET @mysql_undo_end = IF(@mysql_undo_ok = ${statementCount} AND ${settings}, 'COMMIT', 'ROLLBACK');`,
    'PREPARE mysql_undo_end FROM @mysql_undo_end;',
    'EXECUTE mysql_undo_end;',
    'DEALLOCATE PREPARE mysql_undo_end;',
    'ROLLBACK;',
  ];
}

const UNPROVEN = '/* unproven */';

/**
 * One undo statement and its guard. The statement is gated on the counter: it can change a row only when exactly `index`
 * statements before it were counted. After a failure the count is stuck, and in a new session the variable is NULL, so no
 * later statement changes anything.
 *
 * (original note:)  Columns in `unproven` show as a placeholder and are not compared: previews only. */
export function renderOperation(op: PlanOperation, info: TableInfo, unproven: ReadonlySet<string>, index: number): string {
  const cols = info.columns.filter((c) => !c.generated);
  const lit = (c: ColumnInfo, row: Row) => (unproven.has(c.name) ? UNPROVEN : literalFor(c, row[c.name] ?? null));
  const gate = `@mysql_undo_ok = ${index}`;
  const where = (row: Row) =>
    [gate, ...cols
      .filter((c) => !unproven.has(c.name))
      .map((c) => exactPredicate(c, row[c.name] ?? null))].join(' AND ');
  const t = quoteTable(op.schema, op.table);
  let stmt: string;
  if (op.kind === 'insert') {
    const row = op.target as Row;
    stmt = `INSERT INTO ${t} (${cols.map((c) => quoteIdent(c.name)).join(', ')}) SELECT ${cols.map((c) => lit(c, row)).join(', ')} FROM DUAL WHERE ${gate};`;
  } else if (op.kind === 'delete') {
    stmt = `DELETE FROM ${t} WHERE ${where(op.expect as Row)};`;
  } else {
    const row = op.target as Row;
    stmt = `UPDATE ${t} SET ${cols.map((c) => `${quoteIdent(c.name)} = ${lit(c, row)}`).join(', ')} WHERE ${where(op.expect as Row)};`;
  }
  return `${stmt}\n${GUARD}`;
}

const comment = (lines: string[]) => lines.flatMap((l) => l.split('\n')).map((l) => `-- ${l}`);

export interface RenderInput {
  statements: string[];
  conflicts: readonly Conflict[];
  refusals: readonly Refusal[];
  /** Schema problems: no statement at all, because column names cannot be trusted. */
  withoutStatements: boolean;
}

/** Applicable: runnable text. Otherwise every line is a comment, so the file does nothing if it is run. */
export function renderSql(input: RenderInput): string {
  const applicable = input.conflicts.length === 0 && input.refusals.length === 0;
  if (applicable) return [...HEADER, 'START TRANSACTION;', ...input.statements, ...footer(input.statements.length), ''].join('\n');
  const why = [
    ...input.refusals.map((r) => `refused (${r.code}): ${r.reason}`),
    ...(input.conflicts.length > 0 ? [`${input.conflicts.length} conflict(s); see plan.conflicts`] : []),
  ];
  const lines = ['NOT APPLICABLE: this undo is not safe to run.', ...why];
  if (!input.withoutStatements) lines.push('Preview of what the undo would do, for reading only:', ...HEADER, 'START TRANSACTION;', ...input.statements, ...footer(input.statements.length));
  return `${comment(lines).join('\n')}\n`;
}
