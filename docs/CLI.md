# CLI: `mysql-undo`

The command is a thin layer over the SDK. It parses arguments, asks questions and prints. Every database action is an SDK call (`find`, `plan`, `checkPlan`, `apply`, `doctor`). Only `apply` writes to your database.

```bash
export DATABASE_URL='mysql://user@host:3306/shop'   # or --host --user --database; see "Connection"
mysql-undo doctor                                    # is the server set up for this?
mysql-undo --last 10m --table users                  # list, pick, write undo.sql and undo.plan.json
mysql-undo apply undo.plan.json                      # check again, show, confirm, apply
```

## Commands

`mysql-undo --last <duration> [--table <name>] [--choose <n|id[,..]>] [--out-dir <dir>] [--max-tables <n>]`

Lists the committed transactions of the window, newest last, each with its time, tables, operation counts and a bounded before/after sample (3 changes, 12 columns, 40 characters per cell, 20 bytes per binary cell; every cut is marked). Each transaction shows its number and its id (`binlog.000001:5572149-5572293`). Then you choose one or more by number or by id. It builds the plan and writes `undo.sql` and `undo.plan.json` (mode 0600, because they hold row data). It applies nothing.

- `--table name` or `schema.name`: one table, with all that its transactions changed. Without `--table` it lists the transactions of **every table of the database in the URL** (see "All tables").
- Without a terminal and without `--choose` it prints the list, writes nothing and exits 0.
- **Choose by id in a second run.** The window ends "now", so between two runs an old transaction can leave it and a new one can enter, and the numbers shift. An id never changes. An id that is not in the window, or belongs to a withheld transaction, is a usage error (exit 3, nothing written): it never falls back to another transaction. Several choices are comma separated.
- When files are written, the output (text and JSON `result.chosen`) lists each chosen transaction: number, id, time, tables and counts.
- It never overwrites a file and never follows a symlink. If `undo.sql` or `undo.plan.json` exists: without a terminal it exits 2 and leaves the file as it is. On a terminal it asks whether to write `undo-2.sql` and `undo-2.plan.json` instead (the next free number). The old files are not touched.
- A plan that cannot be proven safe (a conflict, an unproven column, a table without a key) writes nothing and exits 2.

`mysql-undo apply <plan-file> [--yes]`

Reads the plan file, runs the checks of `apply` without locks (server identity, table definitions, key, columns, values, cascading foreign keys), prints what will change, and asks you to type the word `apply`. Any other answer stops, and nothing is written. `--yes` skips only that question: every check still runs, and a refusal is still a refusal. `apply` then repeats every check under row locks and writes in one transaction, or changes nothing.

- Without a terminal and without `--yes` it exits 2 at once, before it reads stdin or connects.
- The plan file is executable authority, like a SQL script (see `docs/SDK.md`). The checksum finds accidents, not tampering. The live check refuses a plan whose "current row" images do not match the database. It does not refuse a plan whose target images were edited.

`mysql-undo doctor`

Checks `log_bin`, `binlog_format`, `binlog_row_image`, `binlog_transaction_compression`, `binlog_row_value_options`, `binlog_error_action`, binary log retention, the privileges, and whether the connection is encrypted. Each failure and warning prints the exact fix, for example `SET PERSIST binlog_format = 'ROW';` or a `GRANT`. Nothing is run for you.

- The privilege fixes are `GRANT` statements for the account the server reports (`CURRENT_USER()`), with quoting for the account name. The `SELECT` grant is for the schema in the URL, with `_` and `%` escaped so it covers that schema only. A statement is never printed for a name that cannot be quoted safely (backslash, control characters): the check fails and says to write the `GRANT` by hand. No statement holds a password.
- Retention `0` ("never expire") and automatic purge off pass, with a note about disk space. Retention under one day warns.
- A privilege that cannot be proven by a query (a role, a table-level grant, `INSERT`/`UPDATE`/`DELETE` for apply) is `unknown`, not a pass.
- `doctor` needs a database in the URL to check `SELECT`.

## Connection

`DATABASE_URL=mysql://user:password@host:3306/database`, or flags: `--host --port --user --database`. A flag wins over the same part of the URL, or is refused with exit 3 before any connection: it never falls back to the URL's value or to a default. `--host` takes a host name or an IP address only (an IPv6 address works with or without brackets); a port goes in `--port`. An empty `--host`, `--user`, `--database` or `--password` is refused.

- `--password-prompt` asks for the password without echo. It needs a terminal.
- `--password <pw>` works, but a password in an argument shows in process lists and shell history. The command warns on stderr. Prefer `DATABASE_URL` or `--password-prompt`.
- `--tls` encrypts the connection. `--allow-public-key-retrieval` lets a `caching_sha2_password` user log in without TLS, on a trusted network only.
- `--timeout <seconds>` (default 120), `--max-memory-mb <n>` (default 256).

The password and the connection URL are never printed, also on a failed connection, in `--debug` output, in a file, or in an error. Text from the database (values, table and column names, keys, client text, error messages) is printed with control characters, escape sequences, bidi controls and line separators escaped (`\e`, `\x85`, `\u{202e}`). Only driver and error text is searched for the password. Names, keys, codes and row values are printed as they are, so a short password such as `t` does not change them.

## Output and `--json`

Every command takes `--json`. Then stdout holds exactly one JSON document and nothing else. Prompts, warnings and the report for people go to stderr.

```json
{ "ok": false, "command": "apply", "exitCode": 2,
  "result": { },
  "error": { "code": "APPLY_REFUSED", "message": "…", "hint": "…", "details": { } },
  "warnings": [] }
```

`ok` is true when the exit code is 0. `result` is the command result when there is one. `error.code` is an SDK error code (`UndoError.code`) or one of `USAGE`, `NOTHING_FOUND`, `ALL_TABLES_REFUSED`, `NO_TERMINAL`, `STOPPED`, `OUTPUT_EXISTS`, `PLAN_NOT_APPLICABLE`, `INTERNAL`.

- `list` result: `window`, `complete`, `transactions` (`number`, `id`, `time`, `counts`, `changes`, `sample`, `warnings`, `clientText`), `withheld`, `refusedTables`, `chosen`, `files`, `plan`.
- Sample cells: BIGINT and DECIMAL stay strings. A binary value is `{ "hex": "…", "bytes": N }` (hex cut at 20 bytes). `-0` is written as `-0`. ENUM is `{ "value": 2, "label": "active" }` and SET is `{ "value": "3", "labels": ["a", "b"] }`. A sample image is `{ values, truncated: [column names], omittedColumns }`.
- `apply` result: `status`, `rows`, `tables`, `warnings`.
- `doctor` result: `ok`, `serverVersion`, `account`, `schema`, `checks` (`id`, `kind`, `needed`, `status`, `found`, `expected`, `fix`, `note`).

ENUM and SET samples show the label with the stored value (`'active' (2)`, `'a,b' (3)`). The label comes from the column type. It is for reading only: the plan and `undo.sql` hold the stored value. When the type does not parse, or an index or bit has no member, only the stored value is shown. Index 0 is shown as `0 (invalid value)`.

## Exit codes

| Code | Meaning |
| --- | --- |
| 0 | Success: a listing, a written plan, an applied undo, a doctor without failures (warnings and "not proven" do not fail). |
| 1 | Nothing found. This is not proof that nothing changed: the log may not reach back that far (retention), or the user may not see the table. |
| 2 | Refused, a conflict, or the undo could not be proven safe. Includes: a plan that is not applicable, a changed row or table, `apply` without a terminal and without `--yes`, an existing output file, a stopped confirmation, `ApplyFailedError` (the message says whether the rollback was confirmed), a doctor setting that fails, every table refused. |
| 3 | Usage error: a bad flag or duration, no connection given, `--password-prompt` without a terminal, an unreadable plan file, a `--choose` number or id that is not available, a connection flag that cannot be used exactly as given, no database for an all-tables listing, too many tables. Found before any connection where possible. |
| 4 | Connection, login or privilege error, also a doctor privilege failure. |
| 5 | Unknown outcome: the connection ended after `COMMIT` was sent, or an unnamed error came while applying. The undo may or may not be committed. **Do not run the plan again.** Check the table (`mysql-undo --last …`) and compare it with what you expect. |

## All tables (no `--table`)

The SDK scans the database of the URL. It finds the tables that have row events in the range, then runs the same checks as a single-table `find` for each one (visibility, InnoDB, DDL in the window, statement-format DML, undecodable events). A transaction that changed several tables is listed once.

- A table that fails a check is printed as `REFUSED` with its reason and listed in `refusedTables`. It is never skipped without a word. Tables that share a transaction with a refused table are refused too, so a transaction that touched a refused table is never offered.
- Compressed transactions, partial JSON updates, unknown events, or statement-format DML in the database anywhere in the range end the whole call with an error: they cannot be attributed to a table.
- At most 50 tables (`--max-tables`, up to 500). The memory limit applies to the whole call and gives an error, never a partial list.
- Without a database in the URL and without `schema.table` it exits 3.

## Limits

- Times are the server's BEGIN time in whole seconds (UTC). `--last` uses the server clock and is widened by one second.
- The list cannot tell an earlier undo from the damage: an applied undo is itself a transaction in the log.
- Peak memory of `apply` is about three copies of the plan (parse, check, apply). The parser limit is 64 MiB, checked before the file is read.
- Ctrl-C closes the connections once. During `apply` the SDK then settles with the failure or the unknown outcome. A second Ctrl-C is ignored.
