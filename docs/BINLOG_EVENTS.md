# Binlog event types

The index scan names every event with the `Event_type` text of `SHOW BINLOG EVENTS`. `src/binlog-events.ts` holds
the table, with the type code and the MySQL source that justifies each entry. A type that is not in the table is
refused with `UndecodableEventError`. `Unknown` is never ignored as a whole.

## Stop (type 3)

A clean shutdown writes a Stop event as the last event of the file (`MYSQL_BIN_LOG::close` with
`LOG_CLOSE_STOP_EVENT`, `sql/binlog.cc`). It has a header and no body, so it carries no row data. zongji 0.9.0 has
no class for it and reports it as `Unknown`, without the type code.

The reader therefore skips an `Unknown` event only if all of these hold:

- phase 1 (the index scan) saw the server name an event `Stop` ending at the same `file:End_log_pos`;
- the event has no body (size 0);
- the caller has shown that `binlog_error_action` is not `IGNORE_ERROR`.

The last condition exists because the server also writes a Stop when it turns binary logging off after a write
error. Changes made after that are in no log. With `IGNORE_ERROR` (or an unreadable setting) a Stop in the window
is refused. If the setting was changed after such an event, a gap can go unseen. This limit is not detectable.

## Other types

Accepted without row data: Format_desc, Rotate, Previous_gtids, Gtid, Anonymous_Gtid, Rows_query, Intvar, RAND,
User var. Row events are read as before. Refused: Incident (the server lost events), Ignorable, Heartbeat,
Transaction_context, View_change, the pre-GA row events, and any name not in the table. Start_v3 and Slave are not
accepted: a current server does not write them.

## Crash

A transaction is written to the log as one unit, so a file ends inside one only after a crash. Whether the engine kept
such a transaction is not shown by the log. When a file ends with an open transaction that touched the table, or
one that cannot be shown to be unrelated, the read is refused. An open transaction on other tables is dropped with a
warning. It is never joined to the next file. If a crash cuts an event in half, the server refuses to list or dump
the file, and the read fails with a purged-logs style error.

## Time gaps

While the server is down it writes nothing. A gap in event times across a restart is normal.
