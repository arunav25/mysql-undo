import { describe, expect, it } from 'vitest';
import {
  BinlogDisabledError,
  BinlogFormatError,
  RowImageError,
  SchemaChangedError,
  StatementFormatError,
  UndecodableEventError,
  UnsupportedEngineError,
  ArgumentError,
  TableNotVisibleError,
} from '../../src/errors.js';
import { createUndoWithHooks } from '../../src/undo.js';
import { readSettings } from '../../src/db/settings.js';
import { servers } from '../helpers/servers.js';
import { connect, sleep, withDb, type Env } from '../helpers/sdk.js';

/** Writes with a changed session setting on its own connection, then flushes so later tests start in a clean file. */
async function writeWith(env: Env, sets: string[], sql: string[]): Promise<void> {
  const c = await connect(env.uri);
  try {
    for (const s of sets) await c.query(s);
    for (const q of sql) await c.query(q);
  } finally {
    await c.end();
  }
}

describe.each(servers)('MySQL $version: guards', ({ uri, version }) => {
  async function setup(env: Env, extra = '') {
    await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY, v VARCHAR(10), j JSON) ENGINE=InnoDB ${extra}`);
    return env.cleanWindow();
  }

  it('refuses partial row images (MINIMAL, NOBLOB), never null-filled rows', async () => {
    for (const mode of ['MINIMAL', 'NOBLOB']) {
      await withDb(uri, async (env) => {
        await env.admin.query(`CREATE TABLE ${env.db}.p (id INT PRIMARY KEY, v VARCHAR(10), tx TEXT) ENGINE=InnoDB`);
        const since = await env.cleanWindow();
        await writeWith(env, [`SET SESSION binlog_row_image = '${mode}'`], [`INSERT INTO ${env.db}.p VALUES (1, 'a', 'text')`, `UPDATE ${env.db}.p SET v = 'b' WHERE id = 1`]);
        await expect(env.undo().find({ table: 'p', since })).rejects.toBeInstanceOf(RowImageError);
      });
    }
  });

  it('refuses compressed transactions', async () => {
    await withDb(uri, async (env) => {
      const since = await setup(env);
      await writeWith(env, ['SET SESSION binlog_transaction_compression = ON'], [`INSERT INTO ${env.db}.t VALUES (1, 'a', NULL)`]);
      await expect(env.undo().find({ table: 't', since })).rejects.toBeInstanceOf(UndecodableEventError);
    });
  });

  it('refuses partial JSON updates', async () => {
    await withDb(uri, async (env) => {
      const since = await setup(env);
      await env.admin.query(`INSERT INTO ${env.db}.t VALUES (1, 'a', '{"a": 1, "b": "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx"}')`);
      await writeWith(env, ["SET SESSION binlog_row_value_options = 'PARTIAL_JSON'"], [`UPDATE ${env.db}.t SET j = JSON_SET(j, '$.a', 2) WHERE id = 1`]);
      await expect(env.undo().find({ table: 't', since })).rejects.toBeInstanceOf(UndecodableEventError);
    });
  });

  it('refuses statement-format DML', async () => {
    await withDb(uri, async (env) => {
      const since = await setup(env);
      const c = await connect(env.uri);
      try {
        await c.query(`USE ${env.db}`);
        await c.query("SET SESSION binlog_format = 'STATEMENT'");
        await c.query("SET SESSION transaction_isolation = 'REPEATABLE-READ'");
        await c.query("INSERT INTO t VALUES (1, 'a', NULL)");
      } finally {
        await c.end();
      }
      await expect(env.undo().find({ table: 't', since })).rejects.toBeInstanceOf(StatementFormatError);
    });
  });

  it('refuses DDL on the table inside the window, also across a rotated file', async () => {
    await withDb(uri, async (env) => {
      const since = await setup(env);
      await env.admin.query(`INSERT INTO ${env.db}.t VALUES (1, 'a', NULL)`);
      await env.admin.query(`ALTER TABLE ${env.db}.t ADD COLUMN x INT AFTER id`);
      await env.admin.query('FLUSH BINARY LOGS');
      await env.admin.query(`INSERT INTO ${env.db}.t (id, x, v) VALUES (2, 5, 'b')`);
      const err = await env.undo().find({ table: 't', since }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SchemaChangedError);
      expect((err as SchemaChangedError).positions.length).toBeGreaterThan(0);
    });
  });

  it('refuses DDL on a secondary table of a multi-table transaction, even with the same column count', async () => {
    await withDb(uri, async (env) => {
      await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY, v VARCHAR(10), j JSON) ENGINE=InnoDB`);
      await env.admin.query(`CREATE TABLE ${env.db}.s (id INT PRIMARY KEY, a INT) ENGINE=InnoDB`);
      const since = await env.cleanWindow();
      const c = await connect(env.uri);
      try {
        await c.query('BEGIN');
        await c.query(`INSERT INTO ${env.db}.t VALUES (1, 'a', NULL)`);
        await c.query(`INSERT INTO ${env.db}.s VALUES (1, 5)`);
        await c.query('COMMIT');
      } finally {
        await c.end();
      }
      await env.admin.query(`ALTER TABLE ${env.db}.s RENAME COLUMN a TO b`);
      const err = await env.undo().find({ table: 't', since }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(SchemaChangedError);
    });
  });

  it('is not affected by DDL on another table or by an old migration before the window', async () => {
    await withDb(uri, async (env) => {
      await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY, v VARCHAR(10), j JSON) ENGINE=InnoDB`);
      await env.admin.query(`ALTER TABLE ${env.db}.t ADD COLUMN old INT`);
      await sleep(3200);
      const since = new Date(await env.serverNowMs());
      await env.admin.query(`CREATE TABLE ${env.db}.other (id INT)`);
      await env.admin.query(`ALTER TABLE ${env.db}.other ADD COLUMN y INT`);
      await env.admin.query(`INSERT INTO ${env.db}.t (id, v) VALUES (1, 'a')`);
      const res = await env.undo().find({ table: 't', since });
      expect(res.transactions).toHaveLength(1);
    });
  });

  it('refuses a MyISAM table', async () => {
    await withDb(uri, async (env) => {
      const since = await setup(env, 'ENGINE=InnoDB');
      await env.admin.query(`CREATE TABLE ${env.db}.m (id INT) ENGINE=MyISAM`);
      await expect(env.undo().find({ table: 'm', since })).rejects.toBeInstanceOf(UnsupportedEngineError);
    });
  });

  it('reports bad settings and a bad table', async () => {
    await withDb(uri, async (env) => {
      const since = await setup(env);
      const stub = (over: object) =>
        createUndoWithHooks({ uri: env.dbUri }, { readSettings: async (c) => ({ ...(await readSettings(c)), ...over }) });
      await expect(stub({ logBin: false }).find({ table: 't', since })).rejects.toBeInstanceOf(BinlogDisabledError);
      await expect(stub({ binlogFormat: 'STATEMENT' }).find({ table: 't', since })).rejects.toBeInstanceOf(BinlogFormatError);
      await expect(stub({ binlogRowImage: 'MINIMAL' }).find({ table: 't', since })).rejects.toBeInstanceOf(RowImageError);
      await expect(env.undo().find({ table: 'nope', since })).rejects.toBeInstanceOf(TableNotVisibleError);
      await expect(env.undo().find({ table: 't', since: '5 minutes' })).rejects.toBeInstanceOf(ArgumentError);
    });
  });

  it('handles a table named with a backtick, a quote and a semicolon', async () => {
    await withDb(uri, async (env) => {
      const name = 'we`ird"; DROP TABLE x;--';
      await env.admin.query(`CREATE TABLE ${env.admin.escapeId(`${env.db}`)}.${env.admin.escapeId(name)} (id INT PRIMARY KEY) ENGINE=InnoDB`);
      const since = await env.cleanWindow();
      await env.admin.query(`INSERT INTO ${env.admin.escapeId(env.db)}.${env.admin.escapeId(name)} VALUES (7)`);
      const res = await env.undo().find({ table: name, since });
      expect(res.transactions[0]?.changes[0]?.after).toEqual({ id: 7 });
      void version;
    });
  });
});
