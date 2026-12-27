import { readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import { cliEnv, list, numberOf, wideTable, fresh, last } from '../helpers/cli-scenario.js';
import { jsonOf, runCli, tempDir } from '../helpers/cli.js';
import { expectSame, snapshotAll } from '../helpers/plan.js';
import { withDb } from '../helpers/sdk.js';
import { servers } from '../helpers/servers.js';

describe.each(servers)('MySQL $version: the built binary, list to apply', ({ uri }) => {
  for (const damage of ['update', 'delete'] as const) {
    it(`${damage}: list, choose, write both files, apply --yes, table equals its snapshot`, async () => {
      const tmp = tempDir();
      try {
        await withDb(uri, async (env) => {
          const { admin, db } = env;
          await wideTable(env);
          const before = await snapshotAll(env);
          await fresh(env);
          if (damage === 'update') await admin.query(`UPDATE ${db}.t SET name = 'X', price = price + 1, st = 'new', tags = 'a', n = 0`);
          else await admin.query(`DELETE FROM ${db}.t`);
          const damaged = await snapshotAll(env);

          // Listing changes nothing and, without a terminal and without --choose, writes nothing.
          const first = jsonOf(await list(env, ['--last', await last(env), '--table', 't', '--json'], tmp.dir));
          expect(first.exitCode).toBe(0);
          expect(first.result.files).toBeNull();
          expectSame(await snapshotAll(env), damaged);
          const n = numberOf(first, damage);

          const r = await list(env, ['--last', await last(env), '--table', 't', '--choose', String(n)], tmp.dir);
          expect(r.code, r.err).toBe(0);
          expect(r.out).toContain('Wrote undo.sql and undo.plan.json (mode 0600');
          expect(r.out).toContain('Nothing was applied');
          for (const f of ['undo.sql', 'undo.plan.json']) expect(statSync(join(tmp.dir, f)).mode & 0o777).toBe(0o600);
          expect(readFileSync(join(tmp.dir, 'undo.sql'), 'utf8')).toContain('START TRANSACTION');
          expectSame(await snapshotAll(env), damaged);

          const a = await runCli(['apply', 'undo.plan.json', '--yes'], { cwd: tmp.dir, env: cliEnv(env) });
          expect(a.code, a.err).toBe(0);
          expect(a.out).toContain('Applied.');
          expectSame(await snapshotAll(env), before);
          // Nothing but the restored rows: the CHECKSUM is part of the snapshot comparison above.
          const [rows] = await admin.query<RowDataPacket[]>(`SELECT COUNT(*) AS n FROM ${db}.t`);
          expect(Number(rows[0]?.n)).toBe(3);
        });
      } finally {
        tmp.done();
      }
    });
  }

  it('--json: one document; BIGINT and DECIMAL stay strings, binary is hex, ENUM and SET carry labels', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        await wideTable(env);
        await fresh(env);
        await env.admin.query(`UPDATE ${env.db}.t SET name = 'X' WHERE id = 9007199254740993`);
        await env.admin.query(`UPDATE ${env.db}.t SET st = 'it''s, (odd)', tags = 'a,b,c d' WHERE id = 3`);
        const r = await list(env, ['--last', await last(env), '--table', 't', '--json'], tmp.dir);
        // The report for people goes to stderr in JSON mode. stdout holds the one document.
        expect(r.err).toContain('Changes in the last');
        expect(r.out.trimStart().startsWith('{')).toBe(true);
        const doc = jsonOf(r);
        expect(Object.keys(doc).sort()).toEqual(['command', 'exitCode', 'ok', 'result', 'warnings']);
        const tx = doc.result.transactions.find((t: { counts: Array<{ update: number }> }) => t.counts.some((c) => c.update > 0));
        const first = tx.sample[0];
        expect(first.before.values.id).toBe('9007199254740993');
        expect(first.before.values.price).toBe('1234567890.12');
        expect(first.before.values.data).toEqual({ hex: '00ff10', bytes: 3 });
        expect(first.before.values.flags).toEqual({ hex: 'a5', bytes: 1 });
        expect(first.before.values.st).toEqual({ value: 2, label: 'active' });
        expect(first.before.values.tags).toEqual({ value: '3', labels: ['a', 'b'] });
        expect(first.before.values.at).toBe('2026-01-02 03:04:05.123456');
        // The labels are the ones SELECT returns.
        const [rows] = await env.admin.query<RowDataPacket[]>(`SELECT st, tags FROM ${env.db}.t WHERE id = 9007199254740993`);
        expect(rows[0]).toMatchObject({ st: first.before.values.st.label, tags: first.before.values.tags.labels.join(',') });
        const second = doc.result.transactions.flatMap((t: { sample: unknown[] }) => t.sample).find((c: { before?: { values: { id: string } } }) => c.before?.values.id === '3') as { after: { values: Record<string, unknown> } };
        expect(second.after.values.st).toEqual({ value: 3, label: "it's, (odd)" });
        expect(second.after.values.tags).toEqual({ value: '7', labels: ['a', 'b', 'c d'] });
      });
    } finally {
      tmp.done();
    }
  });

  it('text mode shows the ENUM and SET label with the stored value', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        await wideTable(env);
        await fresh(env);
        await env.admin.query(`UPDATE ${env.db}.t SET name = 'X' WHERE id = 9007199254740993`);
        const r = await list(env, ['--last', await last(env), '--table', 't'], tmp.dir);
        expect(r.code).toBe(0);
        expect(r.out).toContain("st='active' (2)");
        expect(r.out).toContain("tags='a,b' (3)");
        expect(r.out).toContain('data=0x00ff10 (3 bytes)');
        expect(r.out).toContain("id='9007199254740993'");
      });
    } finally {
      tmp.done();
    }
  });

  it('nothing found exits 1 and says it is not proof', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        await env.admin.query(`CREATE TABLE ${env.db}.t (id INT PRIMARY KEY) ENGINE=InnoDB`);
        await fresh(env);
        const r = await list(env, ['--last', await last(env), '--table', 't'], tmp.dir);
        expect(r.code).toBe(1);
        expect(r.out).toContain('Nothing found');
        expect(r.out).toContain('not proof');
        const j = jsonOf(await list(env, ['--last', await last(env), '--table', 't', '--json'], tmp.dir));
        expect(j).toMatchObject({ ok: false, command: 'list', exitCode: 1, error: { code: 'NOTHING_FOUND' } });
      });
    } finally {
      tmp.done();
    }
  });
});
