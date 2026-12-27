import { createHash } from 'node:crypto';
import { mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { PlanFileError } from '../../../src/errors.js';
import { parsePlan, serializePlan, writePlanFile } from '../../../src/plan/serialize.js';
import { renderSql } from '../../../src/plan/render.js';
import type { Plan } from '../../../src/plan/types.js';
import { statementTouchesTable } from '../../../src/window/ddl-match.js';

const plan: Plan = {
  formatVersion: 3,
  sql: '-- NOT APPLICABLE\n',
  applicable: false,
  operations: [
    {
      seq: 0, kind: 'update', schema: 's', table: 't', keyColumns: ['id'], key: { id: '9223372036854775807' },
      target: { id: '9223372036854775807', d: -0, b: Buffer.from([0x80, 0xff, 0]), s: 'a\0b', n: null, $b: 'q' },
      expect: { id: '9223372036854775807', d: 1.5, b: Buffer.alloc(0), s: '', n: null },
      transactions: ['f.000001:4-100'],
    },
  ],
  conflicts: [{ kind: 'row-missing', schema: 's', table: 't', key: { id: 5, k: Buffer.from('x') }, message: 'm' }],
  refusals: [{ code: 'no-usable-key', schema: 's', table: 't', reason: 'r', columns: ['a'] }],
  warnings: [{ code: 'trigger', schema: 's', table: 't', names: ['x'], message: 'w' }],
  stats: { transactions: 1, rows: { insert: 0, update: 1, delete: 0 }, skipped: { unchanged: 0, insertedThenDeleted: 0 } },
  source: {
    serverVersion: '8.4.0', serverId: 1, serverUuid: 'u-1', findWindow: { start: { file: 'f', position: 4 }, end: { file: 'f', position: 9 } },
    scannedUntil: { file: 'f', position: 99 }, transactionIds: ['f.000001:4-100'], tables: [{ schema: 's', table: 't', fingerprint: 'ab', keyColumns: ['id'] }], plannedAt: '2026-01-01T00:00:00.000Z',
  },
};

describe('plan file', () => {
  it('round trips every value kind', () => {
    const back = parsePlan(serializePlan(plan));
    expect(back).toEqual(plan);
    expect(Object.is(back.operations[0]?.target?.d, -0)).toBe(true);
    expect(back.operations[0]?.target?.b).toEqual(Buffer.from([0x80, 0xff, 0]));
    expect(back.operations[0]?.target?.s).toBe('a\0b');
    expect(back.operations[0]?.key.id).toBe('9223372036854775807');
  });

  it('carries a format version', () => {
    expect(JSON.parse(serializePlan(plan)).formatVersion).toBe(3);
    for (const v of [1, 2]) {
      const other = serializePlan(plan).replace('"formatVersion":3', `"formatVersion":${v}`);
      expect(() => parsePlan(other)).toThrow(new RegExp(`version ${v} is not supported`));
    }
  });

  it('rejects altered, truncated, malformed and oversized input', () => {
    const text = serializePlan(plan);
    expect(() => parsePlan(text.replace('"serverId":1', '"serverId":2'))).toThrow(expect.objectContaining({ kind: 'checksum' }));
    expect(() => parsePlan(text.slice(0, 50))).toThrow(expect.objectContaining({ kind: 'malformed' }));
    expect(() => parsePlan('[]')).toThrow(PlanFileError);
    expect(() => parsePlan(text, { maxBytes: 100 })).toThrow(expect.objectContaining({ kind: 'too-large' }));
    // A correct checksum over a wrong shape is still rejected.
    const env = JSON.parse(text);
    env.plan.operations[0].kind = 'drop';
    env.checksum = `sha256:${createHash('sha256').update(JSON.stringify(env.plan)).digest('hex')}`;
    expect(() => parsePlan(JSON.stringify(env))).toThrow(expect.objectContaining({ kind: 'malformed' }));
  });

  describe('on disk', () => {
    let dir = '';
    beforeAll(async () => void (dir = await mkdtemp(join(tmpdir(), 'plan-file-'))));
    afterAll(async () => rm(dir, { recursive: true, force: true }));

    it('creates mode 0600 even under umask 0, and never overwrites', async () => {
      const old = process.umask(0);
      try {
        const path = join(dir, 'undo.plan.json');
        await writePlanFile(path, plan);
        expect((await stat(path)).mode & 0o777).toBe(0o600);
        expect(parsePlan(await readFile(path, 'utf8'))).toEqual(plan);
        await expect(writePlanFile(path, plan)).rejects.toMatchObject({ kind: 'exists' });
      } finally {
        process.umask(old);
      }
    });

    it('does not follow a symlink, dangling or not', async () => {
      const target = join(dir, 'victim.txt');
      await writeFile(target, 'keep');
      await symlink(target, join(dir, 'link'));
      await symlink(join(dir, 'nowhere'), join(dir, 'dangling'));
      await expect(writePlanFile(join(dir, 'link'), plan)).rejects.toMatchObject({ kind: 'exists' });
      await expect(writePlanFile(join(dir, 'dangling'), plan)).rejects.toMatchObject({ kind: 'exists' });
      expect(await readFile(target, 'utf8')).toBe('keep');
    });
  });
});

describe('render', () => {
  it('comments every line of a plan that is not applicable', () => {
    const sql = renderSql({
      statements: ["DELETE FROM `t` WHERE `id` <=> 1;\nSET @mysql_undo_ok = IF(ROW_COUNT() = 1, @mysql_undo_ok + 1, (SELECT 1 UNION ALL SELECT 2));"],
      conflicts: [], refusals: [{ code: 'no-usable-key', schema: 's', table: 't', reason: 'multi\nline', }], withoutStatements: false,
    });
    expect(sql.split('\n').filter((l) => l !== '').every((l) => l.startsWith('-- '))).toBe(true);
    expect(sql).toContain('-- DELETE FROM');
  });

  it('writes runnable text with a fixed header only when applicable', () => {
    const sql = renderSql({ statements: ['X;'], conflicts: [], refusals: [], withoutStatements: false });
    expect(sql).toContain('SET NAMES utf8mb4;');
    expect(sql).toContain("SET SESSION time_zone = '+00:00';");
    expect(sql).toMatch(/SET SESSION sql_mode = '[^']*STRICT_ALL_TABLES/);
    expect(sql).not.toMatch(/NO_BACKSLASH_ESCAPES'|,NO_BACKSLASH_ESCAPES/);
    expect(sql).toMatch(/START TRANSACTION;\nX;\nSET @mysql_undo_end = IF\(@mysql_undo_ok = 1 /);
  });
});

describe('statementTouchesTable countCreateTable', () => {
  it('ignores CREATE TABLE by default and counts it on request', () => {
    const q = 'use `s`; CREATE TABLE `t` (id INT)';
    expect(statementTouchesTable(q, 's', 't')).toBeNull();
    expect(statementTouchesTable(q, 's', 't', { countCreateTable: true })).toBe('ddl');
    expect(statementTouchesTable('use `s`; CREATE TABLE `other` (id INT)', 's', 't', { countCreateTable: true })).toBeNull();
  });
});
