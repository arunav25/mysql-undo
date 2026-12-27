import { describe, expect, it } from 'vitest';
import { createUndoWithHooks } from '../../src/undo.js';
import { PurgedLogsError } from '../../src/errors.js';
import { ZongjiReader } from '../../src/reader/zongji-reader.js';
import { Redactor } from '../../src/redact.js';
import { parseUri } from '../../src/args.js';
import { servers } from '../helpers/servers.js';
import { sleep, withDb } from '../helpers/sdk.js';

describe.each(servers)('MySQL $version: window', ({ uri }) => {
  it('reads across rotated files in order and stays complete', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
      const since = await env.cleanWindow();
      await admin.query(`INSERT INTO ${db}.t VALUES (1)`);
      await admin.query('FLUSH BINARY LOGS');
      await admin.query(`INSERT INTO ${db}.t VALUES (2)`);
      await admin.query('FLUSH BINARY LOGS');
      await admin.query(`INSERT INTO ${db}.t VALUES (3)`);
      const res = await env.undo().find({ table: 't', since });
      expect(res.complete).toBe(true);
      expect(res.incompleteReason).toBeUndefined();
      expect(res.transactions.map((t) => t.changes[0]?.after?.id)).toEqual([1, 2, 3]);
      expect(new Set(res.transactions.map((t) => t.start.file)).size).toBe(3);
    });
  });

  it('marks the result incomplete when the window starts before the oldest retained log', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
      await env.cleanWindow(); // a fresh log file starts here
      await admin.query(`INSERT INTO ${db}.t VALUES (1)`);
      // Purging cannot be done on the shared servers, so the retained list is narrowed to the newest file.
      const undo = createUndoWithHooks({ uri: env.dbUri }, { retainedLogs: (logs) => logs.slice(-1) });
      const res = await undo.find({ table: 't', since: '1h' });
      await undo.close();
      expect(res.complete).toBe(false);
      expect(res.incompleteReason).toBe('window-starts-before-oldest-log');
      expect(new Date(res.oldestLogStartedAt ?? '').getTime()).toBeLessThan(Date.now());
      expect(res.warnings.join(' ')).toMatch(/oldest retained binary log/);
      expect(res.transactions.map((t) => t.changes[0]?.after?.id)).toEqual([1]);
      // A window inside the retained file is complete.
      const ok = await env.undo().find({ table: 't', since: new Date(Date.now() - 1500) });
      expect(ok.complete).toBe(true);
    });
  });

  it('includes a statement just inside the window and leaves out one clearly outside', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
      await env.cleanWindow();
      await admin.query(`INSERT INTO ${db}.t VALUES (1)`);
      await sleep(3100);
      const mark = new Date(await env.serverNowMs());
      await admin.query(`INSERT INTO ${db}.t VALUES (2)`);
      const res = await env.undo().find({ table: 't', since: mark });
      expect(res.transactions.map((t) => t.changes[0]?.after?.id)).toEqual([2]);
    });
  });

  it('gives a typed error when the start file is gone', async () => {
    const config = parseUri(uri);
    const reader = new ZongjiReader(config, { tls: undefined, allowPublicKeyRetrieval: false }, new Redactor(uri));
    const ctl = { signal: new AbortController().signal, timeoutMs: 10_000, serverId: 3_000_000_001 };
    const gone = { file: 'binlog.999999', position: 4 };
    await expect(reader.stream({ start: gone, end: { file: gone.file, position: 100 }, schemas: new Set(['x']) }, () => undefined, ctl)).rejects.toBeInstanceOf(PurgedLogsError);
  });

  it('does not return a commit made after the end position was recorded', async () => {
    await withDb(uri, async (env) => {
      const { admin, db } = env;
      await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
      const since = await env.cleanWindow();
      await admin.query(`INSERT INTO ${db}.t VALUES (1)`);
      const undo = createUndoWithHooks({ uri: env.dbUri }, { onEndPosition: async () => void (await admin.query(`INSERT INTO ${db}.t VALUES (2)`)) });
      const res = await undo.find({ table: 't', since });
      await undo.close();
      expect(res.transactions.map((t) => t.changes[0]?.after?.id)).toEqual([1]);
    });
  });
});
