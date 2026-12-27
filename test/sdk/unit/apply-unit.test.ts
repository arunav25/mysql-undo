import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ApplyFailedError, ApplyOutcomeUnknownError, ApplyRefusedError, UndoError } from '../../../src/errors.js';
import { checkPlanConsistency } from '../../../src/plan/validate.js';
import type { Plan } from '../../../src/plan/types.js';

const base = (): Plan => ({
  formatVersion: 3,
  sql: '',
  applicable: true,
  operations: [
    { seq: 0, kind: 'update', schema: 's', table: 't', key: { id: 1 }, keyColumns: ['id'], target: { id: 1, v: 1 }, expect: { id: 1, v: 2 }, transactions: [] },
    { seq: 1, kind: 'insert', schema: 's', table: 't', key: { id: 5 }, keyColumns: ['id'], target: { id: 5, v: 1 }, expect: null, transactions: [] },
    { seq: 2, kind: 'delete', schema: 's', table: 't', key: { id: 6 }, keyColumns: ['id'], target: null, expect: { id: 6, v: 1 }, transactions: [] },
  ],
  conflicts: [],
  refusals: [],
  warnings: [],
  stats: { transactions: 1, rows: { insert: 1, update: 1, delete: 1 }, skipped: { unchanged: 0, insertedThenDeleted: 0 } },
  source: {
    serverVersion: '8.4.0', serverId: 1, serverUuid: 'u', findWindow: { start: { file: 'f', position: 4 }, end: { file: 'f', position: 9 } },
    scannedUntil: { file: 'f', position: 99 }, transactionIds: [], tables: [{ schema: 's', table: 't', fingerprint: 'ab', keyColumns: ['id'] }], plannedAt: '2026-01-01T00:00:00.000Z',
  },
});

describe('checkPlanConsistency', () => {
  it('accepts a consistent plan', () => {
    expect(checkPlanConsistency(base())).toEqual([]);
  });
  const edit = (fn: (p: Plan) => void) => {
    const p = structuredClone(base()) as { -readonly [K in keyof Plan]: Plan[K] };
    fn(p as Plan);
    return checkPlanConsistency(p as Plan).map((r) => r.code);
  };
  it.each([
    ['unlisted table', (p: Plan) => { (p.operations[0] as { table: string }).table = 'x'; }],
    ['other key columns', (p: Plan) => { (p.operations[0] as { keyColumns: string[] }).keyColumns = ['v']; }],
    ['key not equal to the key columns', (p: Plan) => { (p.operations[0] as { key: object }).key = { id: 1, v: 1 }; }],
    ['an insert with an expect', (p: Plan) => { (p.operations[1] as { expect: object }).expect = { id: 5, v: 1 }; }],
    ['a delete with a target', (p: Plan) => { (p.operations[2] as { target: object }).target = { id: 6, v: 1 }; }],
    ['target and expect with other columns', (p: Plan) => { delete (p.operations[0]?.target as Record<string, unknown>).v; }],
    ['other columns in another operation', (p: Plan) => { (p.operations[1] as { target: object }).target = { id: 5 }; }],
    ['a key that is not the expected row', (p: Plan) => { (p.operations[0] as { key: object }).key = { id: 2 }; }],
    ['no key in the plan', (p: Plan) => { (p.source.tables[0] as { keyColumns: null }).keyColumns = null; }],
  ])('rejects %s', (_n, fn) => {
    expect(edit(fn)).toContain('invalid-plan');
  });
});

describe('apply errors', () => {
  it('have distinct classes, codes and JSON', () => {
    const refused = new ApplyRefusedError([{ code: 'conflict', message: 'c' }]);
    const failed = new ApplyFailedError('x.', { writesStarted: true, rollback: 'confirmed' });
    const unknown = new ApplyOutcomeUnknownError('the connection ended after', 2013);
    for (const e of [refused, failed, unknown]) expect(e).toBeInstanceOf(UndoError);
    expect([refused.code, failed.code, unknown.code]).toEqual(['APPLY_REFUSED', 'APPLY_FAILED', 'APPLY_OUTCOME_UNKNOWN']);
    expect(unknown).not.toBeInstanceOf(ApplyFailedError);
    expect(unknown.message).toMatch(/^The outcome is unknown:/);
    expect(unknown.message).not.toMatch(/fail|roll/i);
    expect(failed.message).toMatch(/every table is unchanged/);
    expect(JSON.parse(JSON.stringify(unknown)).code).toBe('APPLY_OUTCOME_UNKNOWN');
    expect(new ApplyFailedError('x.', { writesStarted: true, rollback: 'by-server' }).message).toMatch(/verify with find\(\)/);
  });
});

describe('only apply writes', () => {
  const files = (dir: string): string[] => readdirSync(dir).flatMap((n) => (statSync(join(dir, n)).isDirectory() ? files(join(dir, n)) : [join(dir, n)]));
  const src = files('src').filter((f) => f.endsWith('.ts'));
  const using = (re: RegExp) => src.filter((f) => re.test(readFileSync(f, 'utf8')));
  it('COMMIT, write statements and the write session live only in the apply code', () => {
    expect(using(/query\('COMMIT'\)/)).toEqual([join('src', 'apply', 'apply.ts')]);
    // render.ts only builds the text of undo.sql. It never runs it.
    expect(using(/`(INSERT INTO|UPDATE|DELETE FROM) /).sort()).toEqual([join('src', 'apply', 'write.ts'), join('src', 'plan', 'render.ts')].sort());
    expect(using(/openWriteSession\(/).sort()).toEqual([join('src', 'db', 'session.ts'), join('src', 'undo.ts')].sort());
    expect(using(/runApply\(/).sort()).toEqual([join('src', 'apply', 'apply.ts'), join('src', 'undo.ts')].sort());
  });
});
