// The binlog event types that mysql-undo knows. The index scan classifies every event by the name the server
// reports in SHOW BINLOG EVENTS. A name that is not in this table is refused.
// Codes are the Log_event_type values of MySQL 8.0 and 8.4 (libs/mysql/binlog/event/binlog_event.h).
// Names are the strings of Log_event::get_type_str / get_event_type_as_string (sql/log_event.cc).

export type EventRole = 'handled' | 'harmless' | 'refused';

export interface EventTypeInfo {
  code: number;
  /** Exact text of the Event_type column of SHOW BINLOG EVENTS. */
  name: string;
  role: EventRole;
  /** MySQL file and symbol that justify the role. */
  source: string;
  why: string;
}

const H = 'libs/mysql/binlog/event/binlog_event.h';
const row = (code: number, name: string, role: EventRole, source: string, why: string): EventTypeInfo => ({ code, name, role, source, why });

export const EVENT_TYPES: readonly EventTypeInfo[] = [
  row(2, 'Query', 'handled', `${H} QUERY_EVENT`, 'BEGIN, COMMIT, DDL and statements. Read by the index scan and the reader.'),
  row(3, 'Stop', 'harmless', `${H} STOP_EVENT; sql/binlog.cc MYSQL_BIN_LOG::close(LOG_CLOSE_STOP_EVENT)`, 'The server writes it as the last event of a file at a normal shutdown. It has no body and no row data. See stopsAreClean for the one other case.'),
  row(4, 'Rotate', 'harmless', `${H} ROTATE_EVENT`, 'Names the next file. No row data.'),
  row(5, 'Intvar', 'harmless', `${H} INTVAR_EVENT`, 'Statement format only. Carries LAST_INSERT_ID or AUTO_INCREMENT values, no rows. Statements are handled as Query.'),
  row(13, 'RAND', 'harmless', `${H} RAND_EVENT`, 'Statement format only. Carries RAND() seeds, no rows.'),
  row(15, 'Format_desc', 'harmless', `${H} FORMAT_DESCRIPTION_EVENT`, 'First event of every file. Describes the format.'),
  row(16, 'Xid', 'handled', `${H} XID_EVENT`, 'Commit of a transactional transaction.'),
  row(19, 'Table_map', 'handled', `${H} TABLE_MAP_EVENT`, 'Names the table of the rows that follow.'),
  row(23, 'Write_rows_v1', 'refused', `${H} PRE_GA_WRITE_ROWS_EVENT`, 'Pre-GA row format. A current server does not write it.'),
  row(24, 'Update_rows_v1', 'refused', `${H} PRE_GA_UPDATE_ROWS_EVENT`, 'Pre-GA row format. A current server does not write it.'),
  row(25, 'Delete_rows_v1', 'refused', `${H} PRE_GA_DELETE_ROWS_EVENT`, 'Pre-GA row format. A current server does not write it.'),
  row(26, 'Incident', 'refused', `${H} INCIDENT_EVENT`, 'The server lost events. Changes may be missing.'),
  row(29, 'Rows_query', 'harmless', `${H} ROWS_QUERY_LOG_EVENT`, 'Text of the statement that made the rows. No row data.'),
  row(30, 'Write_rows', 'harmless', `${H} WRITE_ROWS_EVENT`, 'Row data. The index scan reasons about the transaction from Table_map and Xid. The reader decodes the rows.'),
  row(31, 'Update_rows', 'harmless', `${H} UPDATE_ROWS_EVENT`, 'As Write_rows.'),
  row(32, 'Delete_rows', 'harmless', `${H} DELETE_ROWS_EVENT`, 'As Write_rows.'),
  row(33, 'Gtid', 'harmless', `${H} GTID_LOG_EVENT`, 'Transaction identifier. No row data.'),
  row(34, 'Anonymous_Gtid', 'harmless', `${H} ANONYMOUS_GTID_LOG_EVENT`, 'Marker of a transaction without a GTID. No row data.'),
  row(35, 'Previous_gtids', 'harmless', `${H} PREVIOUS_GTIDS_LOG_EVENT`, 'GTID set at the start of a file. No row data.'),
  row(36, 'Transaction_context', 'refused', `${H} TRANSACTION_CONTEXT_EVENT`, 'Group Replication only. Not proven harmless.'),
  row(37, 'View_change', 'refused', `${H} VIEW_CHANGE_EVENT`, 'Group Replication only. Not proven harmless.'),
  row(38, 'XA_prepare', 'handled', `${H} XA_PREPARE_LOG_EVENT`, 'XA transactions are classified by the index scan.'),
  row(39, 'Update_rows_partial', 'handled', `${H} PARTIAL_UPDATE_ROWS_EVENT`, 'Partial JSON updates. Refused when read.'),
  row(40, 'Transaction_payload', 'handled', `${H} TRANSACTION_PAYLOAD_EVENT`, 'Compressed transactions. Refused when read.'),
  row(27, 'Heartbeat', 'refused', `${H} HEARTBEAT_LOG_EVENT`, 'Sent to replicas only, never stored. Not seen in a log, so not accepted.'),
  row(28, 'Ignorable', 'refused', `${H} IGNORABLE_LOG_EVENT`, 'A normal server does not write it to its own log. Not accepted without a sample.'),
  row(14, 'User var', 'harmless', `${H} USER_VAR_EVENT`, 'Statement format only. Carries a user variable value, no rows.'),
];

const byName = new Map(EVENT_TYPES.map((t) => [t.name.toLowerCase(), t]));

/** Case-insensitive. Undefined for a name that is not in the table; the caller refuses. */
export function classifyName(name: string): EventTypeInfo | undefined {
  return byName.get(name.toLowerCase());
}

export const STOP = classifyName('Stop') as EventTypeInfo;
