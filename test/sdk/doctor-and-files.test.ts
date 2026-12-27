import { existsSync, lstatSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RowDataPacket } from 'mysql2/promise';
import { describe, expect, it } from 'vitest';
import { ApplyRefusedError, PlanFileError, writePlanFiles } from '../../src/index.js';
import { createUndoWithHooks } from '../../src/undo.js';
import { scenario } from '../helpers/apply.js';
import { snapshotAll, expectSame } from '../helpers/plan.js';
import { withDb } from '../helpers/sdk.js';
import { servers } from '../helpers/servers.js';

describe.each(servers)('MySQL $version: doctor() and checkPlan()', ({ uri }) => {
  it('doctor() reads only: the binlog position does not move, and it can be called twice', async () => {
    await withDb(uri, async (env) => {
      const [before] = await env.admin.query<RowDataPacket[]>('SHOW BINARY LOG STATUS').catch(() => env.admin.query<RowDataPacket[]>('SHOW MASTER STATUS'));
      const undo = env.undo();
      const first = await undo.doctor();
      await undo.doctor();
      const [after] = await env.admin.query<RowDataPacket[]>('SHOW BINARY LOG STATUS').catch(() => env.admin.query<RowDataPacket[]>('SHOW MASTER STATUS'));
      expect(after[0]?.File).toBe(before[0]?.File);
      expect(after[0]?.Position).toBe(before[0]?.Position);
      expect(first.ok).toBe(true);
      expect(first.account).toContain('root@');
    });
  });

  it('checkPlan() gives the refusal apply would give, and writes nothing', async () => {
    await withDb(uri, async (env) => {
      const undo = env.undo();
      const s = await scenario(env, undo);
      const damaged = await snapshotAll(env);
      const good = await undo.checkPlan(s.plan);
      expect(good).toMatchObject({ ok: true, reasons: [], conflicts: [] });
      expectSame(await snapshotAll(env), damaged);

      await env.admin.query(`UPDATE ${env.db}.a SET v = 777 WHERE id = 1`);
      // The early live check compares the schema, not the values (values are checked under the row locks), so schema and identity are what checkPlan sees.
      await env.admin.query(`ALTER TABLE ${env.db}.b ADD COLUMN w INT`);
      const bad = await undo.checkPlan(s.plan);
      expect(bad.ok).toBe(false);
      const apply = await undo.apply(s.plan).catch((e: unknown) => e);
      expect(apply).toBeInstanceOf(ApplyRefusedError);
      const codes = (apply as ApplyRefusedError).reasons.map((r) => r.code);
      expect(bad.reasons.map((r) => r.code)).toEqual(codes);
    });
  });

  it('checkPlan() refuses a plan from another server identity', async () => {
    await withDb(uri, async (env) => {
      const undo = env.undo();
      const s = await scenario(env, undo);
      const other = createUndoWithHooks({ uri: env.dbUri }, { apply: { mutatePlan: (p) => ({ ...p, source: { ...p.source, serverUuid: '00000000-0000-0000-0000-000000000000' } }) } });
      try {
        const r = await other.checkPlan(s.plan);
        expect(r.ok).toBe(false);
        expect(r.reasons.map((x) => x.code)).toContain('server-mismatch');
      } finally {
        await other.close();
      }
    });
  });
});

describe('writePlanFiles', () => {
  const fakePlan = (sql = 'SELECT 1;') => ({ formatVersion: 3 as const, sql, applicable: true, operations: [], conflicts: [], refusals: [], warnings: [], stats: { transactions: 0, rows: { insert: 0, update: 0, delete: 0 }, skipped: { unchanged: 0, insertedThenDeleted: 0 } }, source: { serverVersion: '8.0.0', serverId: 1, serverUuid: 'u', findWindow: { start: { file: 'f.000001', position: 4 }, end: { file: 'f.000001', position: 4 } }, scannedUntil: null, transactionIds: [], tables: [], plannedAt: '2026-01-01T00:00:00.000Z' } });

  it('writes both files with mode 0600', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'undo-pf-'));
    try {
      await writePlanFiles(fakePlan(), { plan: join(dir, 'p.json'), sql: join(dir, 'u.sql') });
      for (const f of ['p.json', 'u.sql']) expect(statSync(join(dir, f)).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(dir, 'u.sql'), 'utf8')).toBe('SELECT 1;\n');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an existing second file: error with its path, the first file is not left behind, the existing one is untouched', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'undo-pf-'));
    try {
      writeFileSync(join(dir, 'p.json'), 'precious');
      const err = await writePlanFiles(fakePlan(), { plan: join(dir, 'p.json'), sql: join(dir, 'u.sql') }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(PlanFileError);
      expect((err as PlanFileError).kind).toBe('exists');
      expect((err as PlanFileError).path).toBe(join(dir, 'p.json'));
      expect(existsSync(join(dir, 'u.sql'))).toBe(false);
      expect(readFileSync(join(dir, 'p.json'), 'utf8')).toBe('precious');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('an existing first file is never touched, and a symlink is not followed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'undo-pf-'));
    try {
      writeFileSync(join(dir, 'target'), 'target');
      symlinkSync(join(dir, 'target'), join(dir, 'u.sql'));
      const err = await writePlanFiles(fakePlan(), { plan: join(dir, 'p.json'), sql: join(dir, 'u.sql') }).catch((e: unknown) => e);
      expect((err as PlanFileError).kind).toBe('exists');
      expect(readFileSync(join(dir, 'target'), 'utf8')).toBe('target');
      expect(lstatSync(join(dir, 'u.sql')).isSymbolicLink()).toBe(true);
      expect(existsSync(join(dir, 'p.json'))).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('a path that cannot be created: kind write, with the path', async () => {
    const err = await writePlanFiles(fakePlan(), { plan: '/nonexistent-dir/p.json', sql: '/nonexistent-dir/u.sql' }).catch((e: unknown) => e);
    expect((err as PlanFileError).kind).toBe('write');
    expect((err as PlanFileError).path).toBe('/nonexistent-dir/u.sql');
  });
});
