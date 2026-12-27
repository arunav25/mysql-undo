// Lists databases that the tests or the demo left behind on the throwaway servers. It only reads: it never drops anything.
// CI runs it after the tests, when the servers belong to that job. Do not run it against servers that other jobs use.
import mysql from 'mysql2/promise';
import { fullMetadataServer, servers } from '../test/helpers/servers.js';

// `sdk_`, `env_` and `spike_` are the prefixes of the test databases. `sdkX` is the look-alike that one doctor test creates.
export const TEST_DB_PREFIXES = ['sdk_', 'sdkX', 'env_', 'spike_', 'mysql_undo_demo'] as const;

export function isLeftover(name: string): boolean {
  return TEST_DB_PREFIXES.some((p) => name.startsWith(p));
}

async function main(): Promise<number> {
  let found = 0;
  for (const s of [...servers, fullMetadataServer]) {
    const c = await mysql.createConnection(s.uri);
    try {
      const [rows] = await c.query<mysql.RowDataPacket[]>('SELECT SCHEMA_NAME AS n FROM information_schema.SCHEMATA');
      for (const r of rows) {
        const name = String(r.n);
        if (isLeftover(name)) {
          found++;
          process.stdout.write(`MySQL ${s.version}: leftover database ${name}\n`);
        }
      }
    } finally {
      await c.end();
    }
  }
  if (found === 0) process.stdout.write('No leftover databases.\n');
  return found === 0 ? 0 : 1;
}

if (import.meta.url === `file://${process.argv[1]}`) process.exit(await main());
