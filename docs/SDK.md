# SDK: `createUndo`, `find` and `plan`

`find` lists recent committed transactions that changed one table. It reads the row-based binary log. It writes nothing to your database and it never tails the log.

```ts
import { createUndo } from 'mysql-undo';

const undo = createUndo({ uri: 'mysql://user:password@host:3306/shop' });
const result = await undo.find({ table: 'users', since: '10m' });
if (!result.complete) console.warn(result.warnings);
await undo.close();
```

## Options

| Option | Default | Meaning |
| --- | --- | --- |
| `uri` | required | `mysql://user:password@host:port/database`. Kept in private fields. It never appears in an error or a log. |
| `maxMemoryBytes` | 268435456 (256 MiB), minimum 1048576 | Limit for one `find` or `plan` call. See "Memory". |
| `timeoutMs` | 120000 | Deadline for one `find` or `plan` call. Gives `TimeoutError`. |
| `tls` | off | `true` or Node TLS options. The documented route for `caching_sha2_password`. |
| `allowPublicKeyRetrieval` | false | Lets a `caching_sha2_password` user log in without TLS. Insecure on an untrusted network. |

`find({ table, since })`: `table` is `name` or `schema.name` (the schema defaults to the URI database). Without `table`, `find({ since })` lists every table of the URI database (see "All tables" below). `since` is `30s`, `10m`, `2h`, `1d`, or a `Date` in the past. The window is widened by one second, because event times have whole-second precision. The server clock is used, not the clock of the host that runs the SDK.

## Result

- `transactions`: oldest first. Each has `id`, `time` (the BEGIN time), `start` and `end` positions, per-table and per-operation `counts`, `changes` in binlog order with `before` and `after` rows, `unproven` columns and `sideEffects`.
- A transaction is returned when it touched the requested table. It holds the rows of all tables it changed.
- `complete`: `false` when the window starts before the oldest retained binary log. Then `incompleteReason` and `oldestLogStartedAt` are set. Changes older than that log cannot be listed.
- Rolled-back transactions are never in the binlog of InnoDB tables. A transaction that is still open when `find` starts is not returned. It appears after it commits.

## All tables

`find({ since })` without `table` covers one schema: the URI database (no database in the URI is an `ArgumentError`). It lists the tables that have row events in the range, then runs the per-table pipeline of a single-table `find` for each one, with one shared memory meter and one `end` position. A transaction that touched several tables appears once, with the counts of every table.

- A table that fails its check is not skipped: `refusedTables` lists `{ schema, table, code, message, hint, withheld }` for `TABLE_NOT_VISIBLE`, `UNSUPPORTED_ENGINE`, `SCHEMA_CHANGED`, `STATEMENT_FORMAT` and table-scoped `UNDECODABLE_EVENT` (`UndecodableEventError.scope === 'table'`). Anything else (memory limit, timeout, privileges, a range-scoped undecodable event) throws and nothing is returned. A transaction that touched a refused table is removed from `transactions`; its id is in that table's `withheld`.
- Because the transaction of table A is built from the definitions of every table it changed, a refused table B also refuses the tables that share a transaction with it.
- Statement-format DML in the schema has no table map in the log, so its table cannot be named. It throws `StatementFormatError` for the whole call, whatever its time.
- More tables than `maxTables` (default 50, 1 to 500) is an `ArgumentError`.
- The reader needs the columns of every table that has events in the range, so a table the user cannot see can also make the tables beside it refuse (reported, never silent).
- The result of `find({ table })` has no `refusedTables`.

## Value encoding

`NULL` is `null`. TINYINT to INT, YEAR, FLOAT and DOUBLE are numbers (`-0` is kept). BIGINT is a decimal string. DECIMAL is a string with its scale. DATE, DATETIME, TIMESTAMP and TIME are strings as MySQL prints them, with microseconds and zero dates. TIMESTAMP is UTC text. BIT, BINARY, VARBINARY and BLOB are `Buffer`. Text, ENUM, SET and JSON are strings.

Values are exact for integers, DECIMAL, FLOAT, DOUBLE, BIT, binary types, dates and times, ENUM, SET, YEAR and text. JSON is decided per value. A few values cannot be proven exact: an ENUM stored as index 0, text that is not valid UTF-8 in a UTF-8 column, geometry, and JSON values with a decimal, an opaque type or a double outside a proven range. Such a value is listed in `Transaction.unproven` and in `warnings`. A preview is allowed. Undoing such a column must be refused.

## Memory

`find` buffers one open transaction at a time and keeps the result. The meter estimates heap use: `96 + sum(16 + size)` bytes per row image, with `size` of a string as `2 * length`, a Buffer as its length, a number as 8. It is an estimate. It is checked after each decoded row event, so it can be exceeded by one event.

When the estimate passes `maxMemoryBytes`, `find` throws `MemoryLimitError` with `limitBytes`, `observedBytes`, `position` and the hint to use a narrower `since` (or raise the limit). It never returns a truncated result. Transactions of other tables are dropped at commit and do not count afterwards.

## Privileges

The user needs `REPLICATION SLAVE`, `REPLICATION CLIENT` and `SELECT` on the table:

```sql
GRANT REPLICATION SLAVE, REPLICATION CLIENT ON *.* TO 'user'@'host';
GRANT SELECT ON shop.* TO 'user'@'host';
```

`find` registers as a replica with a random `server_id` and checks `SHOW REPLICAS` and `@@server_id` to avoid a collision. Only replicas that set `report_host` are listed, so a collision with an unlisted replica is possible in theory (about 1 in 3 billion).

## Refusals (typed errors, nothing is returned)

All errors extend `UndoError` and have a `code`, a `hint` and a message without secrets.

- `BinlogDisabledError`, `BinlogFormatError`, `RowImageError`: `log_bin` is off, `binlog_format` is not ROW, `binlog_row_image` is not FULL, or a row event has a partial image (session settings, `NOBLOB`).
- `PrivilegeError`, `TableNotVisibleError`, `AuthError`, `ConnectError`: missing grants (the error names the grant), a table the user cannot see, login failures.
- `PurgedLogsError`: a binary log disappeared while reading.
- `UndecodableEventError`: compressed transactions or partial JSON updates anywhere in the read range, rollbacks or XA that touch the table, unknown events.
- `StatementFormatError`: Statement-format DML on the table inside the window.
- `SchemaChangedError`: DDL on the table inside the window, or while `find` ran. Use a window that starts after it. `CREATE TABLE` is not counted.
- `UnsupportedEngineError`: the table is not InnoDB.
- `MemoryLimitError`, `TimeoutError`, `ClosedError`, `ArgumentError`, `ReaderError`: as named.

## Limits

- The binlog is read from the start of the first file that can hold the window, so a narrow `since` is faster.
- Compression and partial-JSON events are refused even if they come from other databases, because they cannot be attributed without decoding them.
- Triggers and cascading foreign keys: their child-row changes may be missing from the log. `find` warns.
- DDL after the last check (a few milliseconds after the end position is read) is not seen. `apply` must re-check.
- `Rows_query` text appears as `clientText` only when `binlog_rows_query_log_events` was ON when the statement ran. It is client text, not trusted.
- Table names and column definitions are read from `information_schema` as the table is now. They are trusted only because no DDL touched the table in the window.

# SDK: `doctor` and `checkPlan`

`undo.doctor()` reads the server setup and the privileges of the connection and returns `{ ok, serverVersion, account, schema, checks }`. It writes nothing and changes no setting. Each check has a stable `id` (`log_bin`, `binlog_format`, `binlog_row_image`, `binlog_transaction_compression`, `binlog_row_value_options`, `binlog_error_action`, `retention`, `priv_replication_client`, `priv_replication_slave`, `priv_select`, `priv_write`, `tls`), a `status` (`pass`, `warn`, `fail`, `unknown`), `found`, `expected`, and for a failure `fix`: the statements or configuration lines an administrator runs. `ok` is false when a check fails. It throws only connection, login, timeout and closed errors.

- The fix for a privilege is a `GRANT` for `CURRENT_USER()` with quoted names and the schema escaped (`_`, `%`). A name with a backslash or a control character gets no statement. No statement holds a password. The statements are printed, never run.
- Retention: `0` and automatic purge off pass with a note; an expiry under one day warns. Where both `binlog_expire_logs_seconds` and `expire_logs_days` exist, the shorter non-zero one counts.
- Privileges that a query cannot prove (roles, proxy users, table-level grants; INSERT, UPDATE and DELETE for apply) are `unknown`.

`undo.checkPlan(plan)` runs the offline check and the early live check of `apply` (server identity, table definitions, key, columns, values, cascading foreign keys) and returns `{ ok, reasons, conflicts, warnings }`. It takes no lock and opens no write session. A passing result proves nothing: `apply` checks again under row locks.

`writePlanFiles(plan, { plan, sql })` writes the plan file and the SQL text, both mode 0600, never overwriting and never following a symlink. If the second file cannot be created, the first is removed, but only if this call created it. `PlanFileError.path` names the file.

# SDK: `plan`

`plan(changes)` turns the result of `find` into undo SQL. It reads the database (SELECT, SHOW and binlog reads) and writes nothing. Its session is `START TRANSACTION READ ONLY`, so the server also refuses a write. `apply` is the only call that writes (see "SDK: `apply`" below).

```ts
const changes = await undo.find({ table: 'users', since: '10m' });
const plan = await undo.plan(changes);       // or { ...changes, transactions: [one] } for a subset
if (plan.applicable) console.log(plan.sql);
else console.log(plan.refusals, plan.conflicts);
await writePlanFile('undo.plan.json', plan);  // mode 0600, never overwrites
```

`timeoutMs` and `maxMemoryBytes` apply as for `find`. Privileges: `SELECT` on the tables, `REPLICATION CLIENT`, `REPLICATION SLAVE`. The trigger list is complete only if the user also has `TRIGGER`.

## Result

- `applicable`: no refusals and no conflicts. Only then is `sql` runnable.
- `sql`: Header, `START TRANSACTION`, one guarded statement per row, a conditional `COMMIT` and a final `ROLLBACK`. When not applicable every line is a `-- ` comment (a preview), and for schema refusals there is no statement at all.
- `operations`: the statements as data: `kind`, `key`, `target` (image to write), `expect` (image the row must hold now). `apply` builds its statements from these, not from `sql`.
- `conflicts`: `value-changed` (with the differing columns), `row-missing`, `key-taken` (with the unique index). Each has `schema`, `table` and `key`.
- `refusals`: reasons the undo cannot be proven safe. See below.
- `warnings`: triggers and cascading foreign keys (with names), an incomplete window, a plan that covers only part of a transaction (`partial-transaction`), and a reminder that conflicts are true only at plan time.
- `stats`, `source`: Counts, and the server version, id, positions, table fingerprints. Never a host, user or URI.

A refusal or a conflict on any table makes the whole plan not applicable.

## How the undo is built

- Events are walked oldest first and the undo is ordered newest first. A row that changed several times ends at its first before-image. A row inserted and deleted again gives nothing. A changed key is followed. Where one statement needs a unique value another frees, the order follows that. If rows swap unique values, the plan refuses (`unorderable-key-change`).
- The row is identified by the primary key, or by a unique index of NOT NULL, whole-column, non-float columns.
- Every statement has the whole after-image in its `WHERE`, compared by bytes for text and binary. Each statement is followed by a `SET @mysql_undo_ok = IF(ROW_COUNT() = 1, @mysql_undo_ok + 1, <error>)`: it counts the statement only if it changed exactly one row, and otherwise fails with error 1242. The file ends with a prepared `COMMIT` that runs only if the count equals the number of statements and the session settings hold, then always `ROLLBACK`. Every statement is also gated on the counter: its `WHERE` has `@mysql_undo_ok = <statements before it>` (the INSERT is `INSERT ... SELECT ... FROM DUAL WHERE @mysql_undo_ok = <n>`). After a failure the counter stops, and in a new session the variable is NULL, so no later statement changes a row. So a mismatch, a failing statement, a deadlock (error 1213), a lock wait timeout (1205) or a lost connection followed by a reconnect leaves every table unchanged, also with a client that keeps going after errors (`mysql --force`, or `source` at the interactive prompt). Tests run the file with such a client on 8.0 and 8.4, including a real deadlock in the first, middle and last statement, a killed connection with the rest sent on a new one, and a lock wait timeout. The file creates no objects, only session variables. It is still not the locked, verified transaction of `apply`: it checks at run time, not under row locks held since the plan.
- The header sets `NAMES utf8mb4`, `time_zone '+00:00'` and `sql_mode 'STRICT_ALL_TABLES,NO_AUTO_VALUE_ON_ZERO,NO_ENGINE_SUBSTITUTION'`. Text that is not plain safe ASCII, and all binary values, are written as hex. No backslash escape is used, so the text holds under `NO_BACKSLASH_ESCAPES` and `ANSI_QUOTES`. Names are quoted with doubled backticks. A name with a control character is refused.
- Generated columns are never written or compared.
- The conflict check runs in the server (a read-only consistent snapshot) and compares exactly: `'a'` and `'A'` are different, `NULL` and `''` are different. A unique value that is held by a row whose bytes differ only by collation is a conflict.

## Refusals

- `no-usable-key`: no primary key and no unique NOT NULL index. Preview only.
- `unprovable-unique-index`: the undo writes to a table with a prefix or functional unique index.
- `unproven-column`: a value that `find` could not prove exact (see "Limits and honest caveats"). Preview only.
- `schema-changed`: DDL touched the table after the event (found in the binlog from the find end position to now), or its definition differs from what `find` saw, or it is gone. No SQL. A harmless `ADD INDEX` also counts.
- `schema-unproven`: the binlog range cannot be scanned (purged file, compressed or undecodable event, missing privilege). No SQL.
- `unorderable-key-change`: rows exchange unique values.
- `non-transactional-table`, `unsupported-identifier`, `unsupported-value`, `unsupported-input`: the table is not InnoDB, a name has a control character, a value does not fit its column (for example a result that went through `JSON.stringify`), or the find result lacks fingerprints (made by hand or by an older version).

## Limits

- Conflicts are true when the plan is made. `apply` checks again under a lock.
- Plans are held in memory. A plan that would pass `maxMemoryBytes` throws `MemoryLimitError`. Select fewer transactions.
- Text keys are compared as bytes and cannot use an index in the conflict query: a large plan on a table keyed by text is slow.
- Applying part of a multi-table transaction is allowed. Rows changed later by unselected transactions show up as conflicts.
- A DDL statement that runs after the plan was made is not seen. `source.scannedUntil` is where the scan stopped.

# SDK: `apply`

`plan.apply()` restores every row of a plan in one transaction, or changes nothing. It is the only call in the package that writes to your database. `undo.apply(plan)` does the same for a plan read with `parsePlan`.

```ts
const plan = await undo.plan(changes);
const result = await plan.apply();                 // { status: 'committed', rows, tables, serverId, serverUuid, warnings }
// or, from a file:
await undo.apply(parsePlan(await readFile('undo.plan.json', 'utf8')));
```

Needs INSERT, UPDATE and DELETE on the plan tables, besides the privileges of `plan()`. `apply` is a non-enumerable method of the plan, so `serializePlan` and JSON output do not change. It uses the plan's data (`operations`) and never runs `plan.sql`.

## What apply does

1. Offline: the plan is copied through the file parser (so it cannot change under apply), then refused unless it is applicable, has operations (at most 5000), and its operations agree with its own tables and keys.
2. Live check on a read session: same server (`server_uuid`, `server_id`, version major.minor), same table definitions (fingerprint), InnoDB, same key, same column set, every value writable exactly, no cascading foreign key that the plan would trigger. The cascade check runs again under the locks, before the first write, because DDL on a child table is not blocked by the locks on the parent.
3. Write session: REPEATABLE READ (a gap lock needs it), strict `sql_mode`, UTC, utf8mb4, `foreign_key_checks` and `unique_checks` on. The settings are read back before anything runs. `START TRANSACTION`, then the server identity is checked again on this connection, because a load balancer can send it to another server than the read session. Then one `SELECT ... FOR UPDATE` per row and per unique value, in a fixed order (table, kind, key). A held lock gives the row lock, a free value a gap lock, and the table a metadata lock that stops DDL.
4. Under the locks: every row must equal its after-image byte for byte, every unique value must be free, and the schema must be unchanged (fingerprint, and a binlog scan from `source.scannedUntil` to now). Otherwise: rollback and `ApplyRefusedError` with the conflicts.
5. Each statement runs in plan order and must match exactly one row. For UPDATE the count is the server's "Rows matched", so a row that already holds the target values still counts.
6. Read-back: every written row is read again and compared with its target (bytes for text and binary, scale for DECIMAL), and every deleted key must be gone. A trigger or a conversion that changed a restored value rolls everything back.
7. COMMIT.

## Outcomes

- `ApplyResult`: Committed.
- `ApplyRefusedError`: nothing was written. `reasons` and `conflicts` say why.
- `ApplyFailedError`: an error before COMMIT was sent (SQL error, count mismatch, read-back mismatch, deadlock, lock wait, deadline, lost connection). Rolled back: every table is unchanged. `rollback` is `confirmed`, or `by-server` when the connection ended and the server does the rollback. AUTO_INCREMENT counters can still have advanced.
- `ApplyOutcomeUnknownError`: the connection ended, or the reply was lost, after COMMIT was sent. The changes may or may not be committed. Run `find` and `plan` again and compare before any retry. The plan object refuses a new apply until then.
- `PrivilegeError`: a write grant is missing (names INSERT, UPDATE or DELETE). Rolled back.

A deadlock or a lock wait timeout is never retried. A concurrent INSERT into a gap that apply holds can deadlock with apply (both wait for the other's gap lock). InnoDB then picks one victim. If it is apply, apply throws `ApplyFailedError` and every table is unchanged.

`timeoutMs` bounds apply until COMMIT is sent. When it passes, or `close()` is called, the sessions are destroyed at once, also on a network that went silent, so apply settles. After COMMIT is sent, apply waits at most 60 seconds for the reply and then reports `ApplyOutcomeUnknownError`. Apply never forces and never overwrites a conflict.

## Applying twice

The same plan object refuses a second call in this process. A plan from a file, or in another process, is stopped by the re-check: after an undo every row holds its target, so the second apply sees `value-changed`, `row-missing` or `key-taken`.

## Limits and honest caveats

- `undo.plan.json` is executable authority. The checksum finds accidents, not tampering: whoever can edit the file can fix the checksum and make `apply` write other values, as long as the rows match the plan's `expect` images. Treat the file like an SQL script that will run.
- Triggers on a plan table run. Their changes to other tables are in the same transaction (committed or rolled back with it) but apply cannot see them. The result carries a warning.
- Cascading foreign keys (CASCADE, SET NULL, SET DEFAULT) are refused when the plan deletes or re-keys a parent row. Child tables that the user cannot see in `information_schema` cannot be found.
- The plan's statement order is the planner's. If rows need a foreign-key order that the planner did not produce, the statement fails and everything rolls back.
- An applied undo is itself logged as a new binlog transaction. Nothing marks it.
- Values that cannot be proven exact are refused: ENUM index 0, invalid UTF-8 in a UTF-8 column, geometry, and some JSON values (decimals, opaque types, doubles outside a proven range).
- A COMMIT whose connection is lost is unknown by design. A test cannot force this on a real server deterministically, so the tests use a hook that destroys the socket at that point.
- Large plans: at most 5000 operations and 20000 locking statements per transaction. A plan over `maxMemoryBytes` throws `MemoryLimitError`.

# Codes

The codes in the `--json` output and in the errors and plans of the SDK, and what to do.

- `ARGUMENT`, `USAGE`, `CLOSED`, `INTERNAL`: a bad option or flag, a closed object, or a bug. Fix the call. Report `INTERNAL`.
- `CONNECT`, `AUTH`, `PRIVILEGE`, `TABLE_NOT_VISIBLE`: cannot connect, log in, or see the table, or a grant is missing. Run `mysql-undo doctor`.
- `BINLOG_DISABLED`, `BINLOG_FORMAT`, `ROW_IMAGE`, `STATEMENT_FORMAT`: the server does not log row images in full. Run `mysql-undo doctor` and apply its fix for future changes.
- `PURGED_LOGS`, `UNDECODABLE_EVENT`, `READER`: a log is gone, cannot be decoded, or the reader failed. Use a narrower window, or ask your administrator.
- `SCHEMA_CHANGED`, `schema-changed`, `schema-unproven`: the table's definition changed, or it could not be checked. Use a window that starts after the change.
- `UNSUPPORTED_ENGINE`, `non-transactional-table`: the table is not InnoDB. Not undoable.
- `MEMORY_LIMIT`, `TIMEOUT`, `too-many-operations`, `lock-budget`: the call is too big. Choose fewer transactions, or a narrower window.
- `no-usable-key`, `unprovable-unique-index`, `unorderable-key-change`: the rows cannot be identified safely. Preview only. Fix the rows by hand.
- `unproven-column`, `enum-index-0`, `invalid-utf8`, `unsupported-value`, `unsupported-identifier`, `unsupported-input`: a value cannot be proven to be restored exactly. Preview only. Restore that column by hand.
- `json-decimal`, `json-opaque-value`, `json-double-unproven`, `json-integer-kind`, `json-key-order-unproven`, `json-too-deep`, `json-too-large`, `json-malformed`: a JSON value cannot be proven to be restored exactly. Preview only. Restore that column by hand.
- `conflict`, `key-mismatch`, `column-mismatch`: a row, a key or the column set no longer matches the plan. Make a new plan from the current data.
- `trigger`, `cascading-fk`, `fk-metadata-unreadable`: side effects that the log may not show. Read the warning. Check the child tables.
- `window-incomplete`, `find-warning`, `partial-transaction`, `stale-plan`: a warning: the window, the plan, or the choice may be incomplete. Read it before you apply.
- `PLAN_FILE`, `invalid-plan`, `not-applicable`, `empty-plan`, `PLAN_NOT_APPLICABLE`: the plan file is damaged or the plan holds nothing it may apply. Make a new plan.
- `server-mismatch`, `session-settings`: the plan came from another server, or the session settings are not the ones needed. Apply on the server that made the plan.
- `already-applied`, `already-running`, `outcome-unknown-earlier`: this plan object was used before in this process. Look at the table before anything else.
- `APPLY_REFUSED`, `APPLY_FAILED`, `APPLY_OUTCOME_UNKNOWN`: `apply` wrote nothing, rolled back, or does not know. Read the reasons. For the last one, check the table first.
- `NOTHING_FOUND`, `ALL_TABLES_REFUSED`, `NO_TERMINAL`, `STOPPED`, `OUTPUT_EXISTS`: the command found nothing, every table was refused, there is no terminal to ask, you stopped it, or the output file exists. Read the message. No file is overwritten.
