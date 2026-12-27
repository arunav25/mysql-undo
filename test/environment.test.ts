import { randomUUID } from 'node:crypto';
import mysql, { type RowDataPacket } from 'mysql2/promise';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { fullMetadataServer, servers } from './helpers/servers.js';

// Proves the test servers are real, have the binlog defaults the product relies on,
// and record an UPDATE as a row event.
describe.each(servers)('MySQL $version test server', ({ version, uri }) => {
  const database = `env_${randomUUID().replaceAll('-', '')}`;
  let db: mysql.Connection;

  beforeAll(async () => {
    db = await mysql.createConnection({ uri });
    await db.query(`CREATE DATABASE ${database}`);
  });
  afterAll(async () => {
    await db?.query(`DROP DATABASE IF EXISTS ${database}`);
    await db?.end();
  });

  it('has the expected version and default binlog settings', async () => {
    const [[row]] = await db.query<RowDataPacket[]>(
      `SELECT VERSION() AS version, @@log_bin AS logBin, @@binlog_format AS format,
              @@binlog_row_image AS rowImage, @@binlog_row_metadata AS rowMetadata`,
    );
    expect(row?.version).toMatch(new RegExp(`^${version.replace('.', '\\.')}\\.`));
    expect(row).toMatchObject({ logBin: 1, format: 'ROW', rowImage: 'FULL', rowMetadata: 'MINIMAL' });
  });

  it('writes an UPDATE to the binlog as a row event', async () => {
    await db.query(`CREATE TABLE ${database}.users (id INT PRIMARY KEY, name VARCHAR(20))`);
    await db.query(`INSERT INTO ${database}.users VALUES (1, 'a'), (2, 'b')`);
    await db.query(`UPDATE ${database}.users SET name = 'oops'`);

    const [logs] = await db.query<RowDataPacket[]>('SHOW BINARY LOGS');
    const events: RowDataPacket[] = [];
    for (const log of logs) {
      const [rows] = await db.query<RowDataPacket[]>('SHOW BINLOG EVENTS IN ?', [log.Log_name]);
      events.push(...rows);
    }
    const last = events.findLastIndex(
      (e) => e.Event_type === 'Table_map' && String(e.Info).includes(`${database}.users`),
    );
    expect(last).toBeGreaterThan(-1);
    expect(events[last + 1]?.Event_type).toBe('Update_rows');
  });
});

it('has a test server with full row metadata', async () => {
  const db = await mysql.createConnection({ uri: fullMetadataServer.uri });
  try {
    const [[row]] = await db.query<RowDataPacket[]>('SELECT @@binlog_row_metadata AS rowMetadata');
    expect(row?.rowMetadata).toBe('FULL');
  } finally {
    await db.end();
  }
});
