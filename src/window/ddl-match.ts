export type StatementKind = 'dml' | 'ddl' | 'other';

export interface Statement {
  defaultSchema: string | undefined;
  sql: string;
}

/** SHOW BINLOG EVENTS prints `use \`db\`; <sql>` when a default schema was set, and a trailing `/* xid=N *\/`. */
export function splitInfo(info: string): Statement {
  const m = /^use `((?:[^`]|``)*)`; ([\s\S]*)$/.exec(info);
  const sql = (m ? (m[2] ?? '') : info).replace(/\/\* xid=\d+ \*\/\s*$/, '').trim();
  return { defaultSchema: m ? (m[1] ?? '').replaceAll('``', '`') : undefined, sql };
}

const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const ident = (name: string) => `\`?${esc(name)}\`?`;

function stripComments(sql: string): string {
  return sql.replace(/\/\*[\s\S]*?\*\//g, ' ').replace(/(^|\s)--[^\n]*/g, ' ').trim();
}

function mentionsTable(sql: string, schema: string, table: string, defaultSchema: string | undefined): boolean {
  const qualified = new RegExp(`(?<![\\w$])${ident(schema)}\\s*\\.\\s*${ident(table)}(?![\\w$])`, 'i');
  if (qualified.test(sql)) return true;
  if (defaultSchema?.toLowerCase() !== schema.toLowerCase()) return false;
  return new RegExp(`(?<![\\w$.])${ident(table)}(?![\\w$])`, 'i').test(sql);
}

const mentionsSchema = (sql: string, schema: string) => new RegExp(`(?<![\\w$])${ident(schema)}(?![\\w$])`, 'i').test(sql);

/**
 * Does a statement that is not part of a row transaction touch the table? Conservative:
 * a statement that cannot be classified and runs in the table's schema counts as touching.
 * Returns 'ddl' or 'dml' when it touches, else null.
 */
export function statementTouchesTable(
  info: string,
  schema: string,
  table: string,
  opts: { countCreateTable?: boolean } = {},
): 'ddl' | 'dml' | null {
  const { defaultSchema, sql: raw } = splitInfo(info);
  const sql = stripComments(raw);
  const verb = /^\(?\s*([a-z]+)/i.exec(sql)?.[1]?.toLowerCase() ?? '';
  const sameSchema = defaultSchema?.toLowerCase() === schema.toLowerCase();
  if (['insert', 'update', 'delete', 'replace', 'load'].includes(verb)) {
    return sameSchema || mentionsTable(sql, schema, table, defaultSchema) ? 'dml' : null;
  }
  if (['flush', 'analyze', 'optimize', 'repair', 'grant', 'revoke', 'set', 'begin', 'commit', 'savepoint', 'release'].includes(verb)) {
    return mentionsTable(sql, schema, table, defaultSchema) ? 'ddl' : null;
  }
  if (/^(create|alter|drop)\s+(user|role|database|schema|event|procedure|function|resource|tablespace|logfile|server)\b/i.test(sql)) {
    // A database-level statement touches the table only when it names the schema (DROP DATABASE).
    return /^(drop|alter)\s+(database|schema)\b/i.test(sql) && mentionsSchema(sql, schema) ? 'ddl' : null;
  }
  // CREATE TABLE never changes an existing table. DROP then CREATE shows the DROP, so find ignores it.
  // plan counts it: a table dropped and recreated after the find window is a different table.
  if (/^create\s+(temporary\s+)?table\b/i.test(sql)) return opts.countCreateTable && mentionsTable(sql, schema, table, defaultSchema) ? 'ddl' : null;
  if (['create', 'alter', 'drop', 'rename', 'truncate'].includes(verb)) {
    return mentionsTable(sql, schema, table, defaultSchema) ? 'ddl' : null;
  }
  // Unknown: touching when it runs in the schema or names the table.
  return sameSchema || mentionsTable(sql, schema, table, defaultSchema) ? 'ddl' : null;
}

/**
 * Is this a statement-format DML statement that runs in `schema` or names it? Used when the tables of a schema are
 * discovered: such a statement has no Table_map event, so the table it changes cannot be named from the log.
 */
export function dmlInSchema(info: string, schema: string): boolean {
  const { defaultSchema, sql: raw } = splitInfo(info);
  const sql = stripComments(raw);
  const verb = /^\(?\s*([a-z]+)/i.exec(sql)?.[1]?.toLowerCase() ?? '';
  if (!['insert', 'update', 'delete', 'replace', 'load'].includes(verb)) return false;
  return defaultSchema?.toLowerCase() === schema.toLowerCase() || mentionsSchema(sql, schema);
}
