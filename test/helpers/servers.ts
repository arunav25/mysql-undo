// The real MySQL servers that tests run against: the throwaway servers of docker-compose.yml.
// Each test creates its own database and drops it afterwards.
// Where the servers have other addresses, set TEST_MYSQL_80, TEST_MYSQL_84 and TEST_MYSQL_84_FULL to `host:port`.
const uri = (address: string | undefined, port: number) => `mysql://root:local-test-only@${address || `127.0.0.1:${port}`}`;

export const servers = [
  { version: '8.0', uri: uri(process.env.TEST_MYSQL_80, 33080) },
  { version: '8.4', uri: uri(process.env.TEST_MYSQL_84, 33084) },
] as const;

// MySQL 8.4 with binlog_row_metadata=FULL. Everything else must work without it.
export const fullMetadataServer = {
  version: '8.4',
  uri: uri(process.env.TEST_MYSQL_84_FULL, 33085),
} as const;
