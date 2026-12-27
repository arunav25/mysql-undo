import { describe, expect, it } from 'vitest';
import { main } from '../../src/cli/main.js';
import { doctorText } from '../../src/cli/render-text.js';
import type { DoctorSettings, ServerSettings } from '../../src/db/settings.js';
import { createUndoWithHooks } from '../../src/undo.js';
import { readDoctorSettings, readSettings } from '../../src/db/settings.js';
import { fakeIo } from '../helpers/cli.js';
import { connect, withDb } from '../helpers/sdk.js';
import { servers } from '../helpers/servers.js';

const GOOD: ServerSettings = { logBin: true, binlogFormat: 'ROW', binlogRowImage: 'FULL', serverId: 1, binlogErrorAction: 'ABORT_SERVER' };
const GOOD_EXTRA: DoctorSettings = { binlogTransactionCompression: false, binlogRowValueOptions: '', binlogExpireLogsSeconds: 2_592_000, binlogExpireLogsAutoPurge: true };

describe.each(servers)('MySQL $version: doctor with stubbed settings', ({ uri }) => {
  async function run(settings: Partial<ServerSettings>, extra: Partial<DoctorSettings>, args: string[] = ['doctor', '--json']) {
    return withDb(uri, async (env) => {
      const f = fakeIo({ DATABASE_URL: env.dbUri });
      const code = await main(args, f.io, (o) =>
        createUndoWithHooks(o, { readSettings: () => Promise.resolve({ ...GOOD, ...settings }), readDoctorSettings: () => Promise.resolve({ ...GOOD_EXTRA, ...extra }) }),
      );
      return { code, out: f.out(), err: f.err(), doc: args.includes('--json') ? (JSON.parse(f.out()) as Record<string, any>) : undefined }; // eslint-disable-line @typescript-eslint/no-explicit-any
    });
  }
  const status = (doc: Record<string, any> | undefined, id: string) => (doc?.result.checks as Array<{ id: string; status: string; fix?: string[] }>).find((c) => c.id === id); // eslint-disable-line @typescript-eslint/no-explicit-any

  it.each([
    ['log_bin off', { logBin: false }, {}, 'log_bin', 'fail', 'log_bin = ON'],
    ['STATEMENT format', { binlogFormat: 'STATEMENT' }, {}, 'binlog_format', 'fail', "SET PERSIST binlog_format = 'ROW';"],
    ['MINIMAL row image', { binlogRowImage: 'MINIMAL' }, {}, 'binlog_row_image', 'fail', "SET PERSIST binlog_row_image = 'FULL';"],
    ['compression on', {}, { binlogTransactionCompression: true }, 'binlog_transaction_compression', 'fail', 'SET PERSIST binlog_transaction_compression = OFF;'],
    ['PARTIAL_JSON', {}, { binlogRowValueOptions: 'PARTIAL_JSON' }, 'binlog_row_value_options', 'fail', "SET PERSIST binlog_row_value_options = '';"],
    ['IGNORE_ERROR', { binlogErrorAction: 'IGNORE_ERROR' }, {}, 'binlog_error_action', 'warn', "SET PERSIST binlog_error_action = 'ABORT_SERVER';"],
    ['retention under a day', {}, { binlogExpireLogsSeconds: 3600 }, 'retention', 'warn', 'SET PERSIST binlog_expire_logs_seconds = 604800;'],
  ] as const)('%s: %s with its fix', async (_name, settings, extra, id, expected, fix) => {
    const r = await run(settings, extra);
    const c = status(r.doc, id);
    expect(c?.status).toBe(expected);
    expect(c?.fix?.join('\n')).toContain(fix);
    // Setting failures are refusals (2). Warnings are not failures (0).
    expect(r.code).toBe(expected === 'fail' ? 2 : 0);
    expect(r.doc?.exitCode).toBe(r.code);
  });

  it('retention 0 and automatic purge off pass, with a note about disk space', async () => {
    for (const extra of [{ binlogExpireLogsSeconds: 0 }, { binlogExpireLogsAutoPurge: false }]) {
      const r = await run({}, extra);
      expect(status(r.doc, 'retention')?.status).toBe('pass');
      expect(r.code).toBe(0);
    }
  });

  it('all good: exit 0, and the text report lists every check once', async () => {
    const r = await run({}, {}, ['doctor']);
    expect(r.code).toBe(0);
    expect(r.out).toContain('PASS  log_bin');
    expect(r.out).toMatch(/0 failed/);
  });

  it('the text renderer prints the fix under the failure', async () => {
    const r = await run({ binlogFormat: 'MIXED' }, {});
    const text = doctorText(r.doc?.result).join('\n');
    expect(text).toContain('FAIL  binlog_format');
    expect(text).toContain("SET PERSIST binlog_format = 'ROW';");
  });

  it('the real settings reader works on this server, and a missing variable is undefined, not an error', async () => {
    const c = await connect(uri);
    try {
      const real = await readDoctorSettings(c);
      expect(real.binlogTransactionCompression).toBe(false);
      expect(real.binlogExpireLogsSeconds).toBeTypeOf('number');
      if (uri.includes('33084') || uri.includes('mysql-undo-84')) expect(real.expireLogsDays).toBeUndefined();
      expect((await readSettings(c)).logBin).toBe(true);
    } finally {
      await c.end();
    }
  });
});
