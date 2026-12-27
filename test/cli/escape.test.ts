import { describe, expect, it } from 'vitest';
import { list, fresh, last } from '../helpers/cli-scenario.js';
import { connect } from '../helpers/sdk.js';
import { jsonOf, tempDir, type CliResult } from '../helpers/cli.js';
import { withDb } from '../helpers/sdk.js';
import { servers } from '../helpers/servers.js';

// ESC, CR, BS, NEL (C1), RLO (bidi), isolate (bidi), DEL, line separator, BEL
const HOSTILE = '\u001b[2Jx\ry\bz\u0085\u202eq\u2066r\u007f\u2028\u0007';
// eslint-disable-next-line no-control-regex
const RAW = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/;

const rawIn = (r: CliResult): string[] => [r.out, r.err].filter((t) => RAW.test(t));

describe.each(servers)('MySQL $version: database text is escaped', ({ uri }) => {
  it('values, names, keys, client text and refusal messages never reach the output raw, in text and JSON', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const { admin, db } = env;
        const table = `t${HOSTILE.replaceAll('\u0007', '').replaceAll('\u007f', '')}`;
        const col = `c${'\u001b[31m\u202e'}`;
        await admin.query(`CREATE TABLE ${db}.${admin.escapeId(table)} (k VARCHAR(80) PRIMARY KEY, ${admin.escapeId(col)} VARCHAR(80), v VARCHAR(80)) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4`);
        await admin.query(`CREATE TABLE ${db}.${admin.escapeId(`old${HOSTILE.replaceAll('\u0007', '').replaceAll('\u007f', '')}`)} (id INT) ENGINE=MyISAM`);
        await admin.query(`INSERT INTO ${db}.${admin.escapeId(table)} VALUES (?, ?, ?)`, [HOSTILE, HOSTILE, HOSTILE]);
        await fresh(env);
        const c = await connect(env.dbUri);
        try {
          await c.query('SET SESSION binlog_rows_query_log_events = ON');
          await c.query(`UPDATE ${admin.escapeId(table)} SET v = 'changed' /* ${HOSTILE.replaceAll('*/', '')} */`);
        } finally {
          await c.end();
        }
        await admin.query(`INSERT INTO ${db}.${admin.escapeId(`old${HOSTILE.replaceAll('\u0007', '').replaceAll('\u007f', '')}`)} VALUES (1)`);

        for (const args of [['--last', await last(env)], ['--last', await last(env), '--json']]) {
          const r = await list(env, args, tmp.dir);
          expect(r.code, r.err).toBe(0);
          expect(rawIn(r), args.join(' ')).toEqual([]);
          // The escaped form is there: the output is not just empty of the text.
          if (args.includes('--json')) {
            expect(r.out).toContain('\\u001b');
            expect(jsonOf(r).result.refusedTables.length).toBeGreaterThan(0);
          } else {
            expect(r.out).toContain('\\e[2J');
            expect(r.out).toContain('\\u{202e}');
            expect(r.out).toContain('client text (untrusted');
            expect(r.out).toContain('REFUSED');
          }
        }
      });
    } finally {
      tmp.done();
    }
  });
});
