// The snapshot helper must tell apart values that older tests could confuse. Without this, "exact match" proves nothing.
import { describe, expect, it } from 'vitest';
import { servers } from '../helpers/servers.js';
import { withDb } from '../helpers/sdk.js';
import { diffSnapshots, snapshotTable } from '../helpers/snapshot.js';

describe.each(servers)('MySQL $version: snapshot sensitivity', ({ uri }) => {
  const pairs: Array<[string, string, string, string]> = [
    ['ENUM index 0 vs the empty label', "e ENUM('a','')", `'nope'`, `''`],
    ['SET mask', "e SET('a','b')", `'a'`, `'b'`],
    ['YEAR 0000 vs 2000', 'e YEAR', '0', '2000'],
    ['JSON integer vs double', 'e JSON', `CAST('2' AS JSON)`, `CAST('2.0' AS JSON)`],
    ['JSON double vs decimal', 'e JSON', `CAST('2.5' AS JSON)`, `CAST(2.5 AS JSON)`],
    ['latin1 bytes', 'e VARCHAR(5) CHARACTER SET latin1', `_latin1 X'e9'`, `_latin1 X'e8'`],
    ['equal under a collation', 'e VARCHAR(5) CHARACTER SET latin1 COLLATE latin1_swedish_ci', `'a'`, `'A'`],
  ];
  it.each(pairs)('%s gives different snapshots', async (_name, def, a, b) => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query("SET SESSION sql_mode = ''");
      await admin.query(`CREATE TABLE ${db}.x (id INT PRIMARY KEY, ${def}) ENGINE=InnoDB`);
      await admin.query(`CREATE TABLE ${db}.y (id INT PRIMARY KEY, ${def}) ENGINE=InnoDB`);
      await admin.query(`INSERT INTO ${db}.x VALUES (1, ${a})`);
      await admin.query(`INSERT INTO ${db}.y VALUES (1, ${b})`);
      const diff = diffSnapshots(await snapshotTable(admin, db, 'x'), await snapshotTable(admin, db, 'y'));
      expect(diff.length).toBeGreaterThan(0);
    });
  });
});
