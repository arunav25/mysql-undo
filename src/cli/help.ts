import { EXIT_TEXT } from './exit.js';
export type HelpTopic = 'main' | 'apply' | 'doctor';

const CONNECTION = `Connection (DATABASE_URL, or flags; a flag wins over the same part of the URL):
  DATABASE_URL=mysql://user:password@host:3306/database
  --host <h> --port <n> --user <u> --database <db>
  --password-prompt          ask for the password without echo (needs a terminal)
  --password <pw>            works, but the password shows in process lists and shell history
  --tls                      encrypt the connection
  --allow-public-key-retrieval  caching_sha2_password without TLS, on a trusted network only
  --timeout <seconds>        deadline for one call (default 120)
  --max-memory-mb <n>        memory limit for one call (default 256)
  --json                     one JSON document on stdout; text for people goes to stderr
  --debug                    more detail on errors (never the password or the URL)`;

const EXIT = `Exit codes:
${EXIT_TEXT.map(([c, t]) => `  ${c}  ${t}`).join('\n')}`;

const TEXT: Record<HelpTopic, string> = {
  main: `mysql-undo: undo accidental INSERT, UPDATE and DELETE statements in MySQL from the row-based binary log.

Usage:
  mysql-undo --last <duration> [--table <name>] [options]   list changes, write undo.sql and undo.plan.json
  mysql-undo apply <plan-file> [--yes] [options]            check again, show, confirm, apply
  mysql-undo doctor [options]                               check the server setup, print the fix for each failure
  mysql-undo --help | --version

The first form changes nothing in the database. Only "apply" writes to it.

List options:
  --last <duration>    30s, 10m, 2h or 1d
  --table <t>          one table (name or schema.name). Without it: every table of the database in the URL
  --choose <n|id[,..]> pick transactions by number or by id (needed without a terminal). Use the id
                       (shown with each transaction) when you choose in a second run: numbers shift as the window moves
  --out-dir <dir>      where undo.sql and undo.plan.json go (default: here). Files are never overwritten
  --max-tables <n>     most tables to scan without --table (default 50)

${CONNECTION}

${EXIT}
`,
  apply: `mysql-undo apply <plan-file> [--yes] [options]

Checks the plan against the live database, shows what will change and asks you to type "apply".
--yes skips only that question. Every check still runs, and a refusal stays a refusal.
Without a terminal and without --yes it refuses at once (exit 2).

${CONNECTION}

${EXIT}
`,
  doctor: `mysql-undo doctor [options]

Checks log_bin, binlog_format, binlog_row_image, retention, privileges and the settings that stop mysql-undo.
Prints the exact fix or GRANT for each failure. Nothing is run for you.

${CONNECTION}

${EXIT}
`,
};

export const helpText = (c: HelpTopic): string => TEXT[c];
