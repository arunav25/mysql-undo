# mysql-undo

You ran an `UPDATE` or `DELETE` without a `WHERE` clause on MySQL, and `mysql-undo` reads the row-based binary log to show what changed and to put the rows back exactly, or to refuse and say why.

## Demo

`npm run demo` damages a table on a throwaway test server, undoes it with the command line, and checks that every row is back exactly. It needs Node 22 or later, and Docker for the test servers:

```bash
git clone https://github.com/arunav25/mysql-undo.git
cd mysql-undo
npm ci
npm run db:up      # throwaway MySQL 8.0 and 8.4
npm run demo       # DEMO_SERVER=8.0 npm run demo uses MySQL 8.0 instead of 8.4
npm run db:down    # deletes the test servers
```

## Try it

One command lists what changed in the last 10 minutes and, when you choose a transaction, writes the undo. It applies nothing.

```bash
mysql-undo --last 10m --table users
```

`mysql-undo` is **not on npm yet**. Build it from source (needs Node 22 or later), then run `node dist/cli/bin.js` where this page says `mysql-undo`:

```bash
git clone https://github.com/arunav25/mysql-undo.git
cd mysql-undo
npm ci
npm run build
```

Give it the connection in `DATABASE_URL` (or `--host --user --database`, see [docs/CLI.md](docs/CLI.md)). The three commands:

```bash
export DATABASE_URL='mysql://user:password@host:3306/shop'
mysql-undo doctor                        # check the server setup; prints the fix or GRANT for each failure
mysql-undo --last 10m --table users      # list, choose, write undo.sql and undo.plan.json (applies nothing)
mysql-undo apply undo.plan.json          # check again, show what changes, ask, apply
```

Every command takes `--json` (one JSON document on stdout). Exit codes: 0 success, 1 nothing found, 2 refused or conflict, 3 usage error, 4 connection or privilege error, 5 unknown outcome (do not retry; check the table first).

## What it can't undo

`mysql-undo` restores every row exactly, in one transaction, or changes nothing. When it cannot prove that, it **refuses**. A **warning** does not stop you. A refusal does.

- **DDL and TRUNCATE.** `DROP`, `TRUNCATE` and `ALTER` are not row changes. They are not read, and not undone. If a statement that changes the table's definition ran in the window (`ALTER`, `TRUNCATE`, `CREATE INDEX`, also a table-level `GRANT` or `ANALYZE TABLE`), the table is refused (`SCHEMA_CHANGED`, `schema-changed`). Use a window that starts after it.
- **A row edited again.** If a row no longer holds the values the change left, or a deleted row's key is taken, that is a conflict. Nothing is overwritten (`conflict`, `value-changed`, `row-missing`, `key-taken`).
- **Tables without a usable key.** You get a preview, and `apply` is refused (`no-usable-key`). A usable key is a primary key, or a unique index of `NOT NULL` whole columns that are not floats. Prefix and functional unique indexes are refused too (`unprovable-unique-index`), as are rows that swap unique values (`unorderable-key-change`).
- **Values it cannot prove exact.** Some values are shown in a preview but never written back (`unproven-column`): an ENUM stored as index 0 (`enum-index-0`), text that is not valid UTF-8 in a UTF-8 column (`invalid-utf8`), geometry values, and JSON values with a decimal, a double outside a proven range, an opaque type, an unusual integer width, unproven key order, or a document that is too deep or too large (`json-*` codes below). An `UPDATE` where only a JSON column changes between values the server may see as equal (such as `2` and `2.0`) is refused as well (`unsupported-value`).
- **Tables that are not InnoDB** (`UNSUPPORTED_ENGINE`, `non-transactional-table`).
- **Names and values that do not fit.** A name with a control character, or a value that does not fit its column, is refused (`unsupported-identifier`, `unsupported-value`, `unsupported-input`).
- **Triggers and foreign-key cascades.** Triggers run again during an undo and can change other tables. A cascade's changes to child tables are not in the binary log, so they are not undone. Both give a warning (`trigger`, `cascading-fk`). An undo that would delete or re-key a parent row that other tables reference with a cascading foreign key is refused (`cascading-fk`, `fk-metadata-unreadable`).
- **Part of a transaction.** Choosing one table of a multi-table transaction is allowed and warned about (`partial-transaction`). Rows that later transactions changed show up as conflicts.
- **Logs that are gone.** If the window starts before the oldest kept binary log, older changes cannot be listed (`window-incomplete`). If a log is purged while it is read, you get `PURGED_LOGS`. Exit code 1 ("nothing found") is not proof that nothing changed.
- **Server settings.** It needs `binlog_format=ROW` and `binlog_row_image=FULL`. Changes made before the setting was right cannot be read (`BINLOG_DISABLED`, `BINLOG_FORMAT`, `ROW_IMAGE`, `STATEMENT_FORMAT`). Compressed transactions, partial JSON updates and unknown events in the range that is read refuse the call, even when they come from another database (`UNDECODABLE_EVENT`).
- **Too much at once.** An apply holds at most 5,000 row changes (`too-many-operations`) and a bounded number of locking statements (`lock-budget`). A call stops at its memory limit (256 MiB by default, `MEMORY_LIMIT`) or its time limit (120 s, `TIMEOUT`). It never returns half a result. Listing without `--table` stops at 50 tables by default (`--max-tables`), and the count can include tables that changed shortly before the window.
- **The original SQL.** The binary log holds row images, not the statement, so `mysql-undo` cannot tell you which statement did the damage. It shows the text of a statement only when the server logged it (`binlog_rows_query_log_events`), and marks that text as untrusted.
- **The undo is logged too.** An applied undo is a new transaction in the binary log, with nothing that marks it. A later listing shows it next to the damage. Do not undo the undo by accident.
- **Which transaction was the mistake.** It cannot know. It lists every transaction that touched the table in the window. A transaction you choose is undone in full, including what it changed in other tables.
- **MariaDB, PostgreSQL, other engines.** Not supported. Only MySQL 8.0 and 8.4 are tested.
- **A lost connection at COMMIT.** If the connection ends after `COMMIT` was sent, the outcome is unknown (`APPLY_OUTCOME_UNKNOWN`, exit code 5). Do not run the plan again. Check the table first.

Every refusal and error has a code, shown in the `--json` output and in the errors and plans of the SDK. [docs/SDK.md](docs/SDK.md#codes) lists them all with what to do.

## Setup

The server needs the MySQL 8 defaults: `log_bin=ON`, `binlog_format=ROW` and `binlog_row_image=FULL`. Binary log compression (`binlog_transaction_compression`) and partial JSON updates (`binlog_row_value_options=PARTIAL_JSON`) must be off for the range you read.

The user needs `SELECT` on the schema, `REPLICATION SLAVE` and `REPLICATION CLIENT`. To apply, it also needs `INSERT`, `UPDATE` and `DELETE` on the tables of the plan. `TRIGGER` makes the trigger list complete.

```sql
GRANT REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO 'user'@'host';
GRANT SELECT ON shop.* TO 'user'@'host';
GRANT INSERT, UPDATE, DELETE ON shop.* TO 'user'@'host';   -- only to apply
```

Run `mysql-undo doctor` to check all of this. It prints the exact fix for each failure and runs nothing for you.

Use `--tls` (or `tls` in `createUndo`) to encrypt the connection. A `caching_sha2_password` user cannot log in without TLS, unless you pass `--allow-public-key-retrieval` (`allowPublicKeyRetrieval: true` in the SDK). That is only safe on a network you trust.

Connect directly to the server. An undo opens more than one connection, so a load balancer or proxy that can send them to different servers is not supported. `apply` checks the server again on the connection that writes, and refuses if it is not the one the plan was made on (`server-mismatch`).

MySQL 8.0 is tested and works. Oracle moved 8.0 to Sustaining Support in April 2026, so plan to leave it.

## SDK examples

The SDK is what the command line uses. Each example below is run against a real MySQL server by this repository's tests. Add `mysql-undo` to your project by building it from source for now (see "Try it").

Look at the undo SQL without writing anything:

```ts
// example: preview
import { createUndo } from 'mysql-undo';

const undo = createUndo({ uri: process.env.DATABASE_URL! });
try {
  const changes = await undo.find({ table: 'users', since: '10m' });
  const plan = await undo.plan(changes);

  if (!plan.applicable) console.log('Cannot undo:', plan.refusals, plan.conflicts);
  else console.log(plan.sql); // a preview, nothing is written
} finally {
  await undo.close();
}
```

This covers **every** transaction that touched the table in that time, not only the mistake, including what those transactions changed in other tables. Read the preview first.

Save the plan to two files you can read (`undo.sql`) and apply (`undo.plan.json`). Both hold row data, so they are created with mode 0600, and an existing file is never overwritten:

```ts
// example: write-plan
import { createUndo, writePlanFiles } from 'mysql-undo';

const undo = createUndo({ uri: process.env.DATABASE_URL! });
try {
  const changes = await undo.find({ table: 'users', since: '10m' });
  const plan = await undo.plan(changes);
  if (!plan.applicable) throw new Error(`Cannot undo: ${plan.refusals.map((r) => r.code)} ${plan.conflicts.length} conflicts`);
  await writePlanFiles(plan, { plan: 'undo.plan.json', sql: 'undo.sql' });
  console.log('Review undo.sql, then apply undo.plan.json');
} finally {
  await undo.close();
}
```

After you have read `undo.sql`, apply the plan file. A row that changed since the plan gives `ApplyRefusedError`, and nothing is written:

```ts
// example: apply-plan
import { readFile } from 'node:fs/promises';
import { ApplyRefusedError, createUndo, parsePlan } from 'mysql-undo';

const undo = createUndo({ uri: process.env.DATABASE_URL! });
try {
  const result = await undo.apply(parsePlan(await readFile('undo.plan.json', 'utf8')));
  console.log(result.status, result.rows);
} catch (err) {
  if (!(err instanceof ApplyRefusedError)) throw err;
  console.log(err.code, err.reasons.map((r) => r.code), err.conflicts.length, 'conflicts. Nothing was written.');
} finally {
  await undo.close();
}
```

Other errors you can catch: `ApplyFailedError` (rolled back, every table unchanged) and `ApplyOutcomeUnknownError` (the connection ended after `COMMIT`: check the table before you retry). Every error extends `UndoError` and has a `code` and a `hint`. Messages never hold a password. See [docs/SDK.md](docs/SDK.md) for all options.

## How it works

1. **Read.** It reads the binary log from the first file that can hold your window, up to the position it saw when it started. It never waits for new events. It keeps one open transaction in memory at a time and stops at a memory limit.
2. **Group.** Row events are grouped into committed transactions. Event times have whole seconds, and the window is widened by one second. The server's clock is used, not yours.
3. **Plan.** Every `INSERT` becomes a `DELETE`, every `DELETE` an `INSERT`, and every `UPDATE` its before-image. The events are walked newest first. A row that changed several times goes back to its first before-image. Generated columns are never written.
4. **Check.** Each row must still hold the values the change left. A deleted row's key must still be free. Table definitions must not have changed since the event, which the log is scanned for, because it does not carry column names by default.
5. **Apply.** One transaction on a write session. It locks every row, checks again under the locks, runs each statement and requires it to change exactly one row, reads every row back and compares it with its target, and only then commits. Any mismatch rolls everything back.
6. **Exact values.** Integers, `BIGINT`, `DECIMAL`, binary types, `BIT`, dates with fractional seconds, `NULL`, `ENUM`, `SET`, `YEAR`, JSON and text are restored from the stored bytes, never through a JavaScript number. What cannot be proven exact is refused.

The binary log reader is a patched copy of [`@vlasky/zongji`](https://github.com/vlasky/zongji) 0.9.0 in `vendor/zongji`. See [docs/PLAN_FILE.md](docs/PLAN_FILE.md) for the plan file.

## Safety

- **Read-only by default.** Listing and planning run on a read-only session. Only `apply` writes to your database.
- **You confirm.** `apply` asks you to type `apply`. `--yes` skips only that question. Every check still runs. Without a terminal and without `--yes`, it stops at once (exit code 2).
- **Everything or nothing.** One transaction, checked again under row locks, and rolled back on any mismatch. Apply never forces and never overwrites a conflict.
- **Refuse when unsure.** If it cannot prove an undo is safe, it says so and writes nothing.
- **Plan files hold your data.** `undo.sql` and `undo.plan.json` contain row data, and `--json` conflict details contain row values. Files are created with mode 0600. Treat them like the table. The plan file is executable authority, like a SQL script: its checksum finds accidents, not tampering.
- **Credentials are never printed.** The password and the connection URL do not appear in output, errors, `--debug` output or files. `--password <pw>` works but shows in process lists and shell history. Prefer `DATABASE_URL` or `--password-prompt`.
- **Text from the database is escaped** when it is printed, so a value cannot move your cursor or hide text. Text that is not valid UTF-8 is shown as hex in lists.
- **Check before you retry.** Exit code 5 means unknown. Look at the table first.

## Status

Early. The SDK and the command line work and are tested on MySQL 8.0 and 8.4, with exact before and after comparisons of the tables. The package is private and not on npm. Try it on a copy of your data first.

## Development

Needs Node 22 or later and Docker.

```bash
npm ci
npm run db:up      # throwaway MySQL 8.0, 8.4 and an 8.4 with full row metadata
npm test
npm run demo
npm run db:down
```

`npm test` runs every example on this page against the real servers.

## License

[MIT](LICENSE)
