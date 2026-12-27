import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { damagedS, list, last } from '../helpers/cli-scenario.js';
import { tempDir } from '../helpers/cli.js';
import { runInPty } from '../helpers/pty.js';
import { withDb } from '../helpers/sdk.js';
import { servers } from '../helpers/servers.js';

describe.each(servers)('MySQL $version: output files', ({ uri }) => {
  it('without a terminal an existing file is never overwritten: exit 2, byte-identical, no second file', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const n = await damagedS(env, tmp.dir);
        writeFileSync(join(tmp.dir, 'undo.sql'), 'precious');
        const r = await list(env, ['--last', await last(env), '--table', 's', '--choose', String(n)], tmp.dir);
        expect(r.code).toBe(2);
        expect(r.err).toContain('undo.sql already exists');
        expect(readFileSync(join(tmp.dir, 'undo.sql'), 'utf8')).toBe('precious');
        expect(existsSync(join(tmp.dir, 'undo.plan.json'))).toBe(false);

        const onlyPlan = tempDir();
        try {
          writeFileSync(join(onlyPlan.dir, 'undo.plan.json'), 'precious');
          const r2 = await list(env, ['--last', await last(env), '--table', 's', '--choose', String(n)], onlyPlan.dir);
          expect(r2.code).toBe(2);
          expect(readFileSync(join(onlyPlan.dir, 'undo.plan.json'), 'utf8')).toBe('precious');
          expect(existsSync(join(onlyPlan.dir, 'undo.sql'))).toBe(false);
        } finally {
          onlyPlan.done();
        }
      });
    } finally {
      tmp.done();
    }
  });

  it('a symlink is not followed: the target stays byte-identical', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const n = await damagedS(env, tmp.dir);
        writeFileSync(join(tmp.dir, 'target.txt'), 'target');
        symlinkSync(join(tmp.dir, 'target.txt'), join(tmp.dir, 'undo.sql'));
        const r = await list(env, ['--last', await last(env), '--table', 's', '--choose', String(n)], tmp.dir);
        expect(r.code).toBe(2);
        expect(readFileSync(join(tmp.dir, 'target.txt'), 'utf8')).toBe('target');
        // A dangling link counts as existing too.
        const dangling = tempDir();
        try {
          symlinkSync(join(dangling.dir, 'nowhere'), join(dangling.dir, 'undo.plan.json'));
          const r2 = await list(env, ['--last', await last(env), '--table', 's', '--choose', String(n)], dangling.dir);
          expect(r2.code).toBe(2);
          expect(existsSync(join(dangling.dir, 'nowhere'))).toBe(false);
        } finally {
          dangling.done();
        }
      });
    } finally {
      tmp.done();
    }
  });

  it('--out-dir writes both files there, 0600, and says so', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const n = await damagedS(env, tmp.dir);
        mkdirSync(join(tmp.dir, 'out'));
        const r = await list(env, ['--last', await last(env), '--table', 's', '--choose', String(n), '--out-dir', 'out'], tmp.dir);
        expect(r.code, r.err).toBe(0);
        expect(r.out).toContain('mode 0600');
        for (const f of ['undo.sql', 'undo.plan.json']) expect(statSync(join(tmp.dir, 'out', f)).mode & 0o777).toBe(0o600);
        expect(existsSync(join(tmp.dir, 'undo.sql'))).toBe(false);
      });
    } finally {
      tmp.done();
    }
  });

  it('with a terminal: answering y writes undo-2.*, the old pair stays; answering n exits 2', async () => {
    const tmp = tempDir();
    try {
      await withDb(uri, async (env) => {
        const n = await damagedS(env, tmp.dir);
        writeFileSync(join(tmp.dir, 'undo.sql'), 'old sql');
        writeFileSync(join(tmp.dir, 'undo.plan.json'), 'old plan');
        const args = ['--last', await last(env), '--table', 's', '--choose', String(n)];
        const no = await runInPty(args, { DATABASE_URL: env.dbUri }, [{ expect: '[y/N]', send: 'n\r' }], tmp.dir);
        expect(no.code).toBe(2);
        expect(existsSync(join(tmp.dir, 'undo-2.sql'))).toBe(false);
        const yes = await runInPty(args, { DATABASE_URL: env.dbUri }, [{ expect: '[y/N]', send: 'y\r' }], tmp.dir);
        expect(yes.code, yes.output).toBe(0);
        expect(yes.output).toContain('Wrote undo-2.sql and undo-2.plan.json');
        expect(readFileSync(join(tmp.dir, 'undo.sql'), 'utf8')).toBe('old sql');
        expect(readFileSync(join(tmp.dir, 'undo.plan.json'), 'utf8')).toBe('old plan');
        expect(statSync(join(tmp.dir, 'undo-2.plan.json')).mode & 0o777).toBe(0o600);
      });
    } finally {
      tmp.done();
    }
  });
});
