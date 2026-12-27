import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import { PurgedLogsError } from '../../../src/errors.js';
import { Redactor } from '../../../src/redact.js';

const password = 'p@ss:w/rd%#1';
const uri = `mysql://bob:${encodeURIComponent(password)}@db.example:3306/shop`;

function forms(): string[] {
  return [
    password,
    encodeURIComponent(password),
    encodeURI(password),
    Buffer.from(password).toString('base64'),
    Buffer.from(`bob:${password}`).toString('base64'),
    uri,
  ];
}

describe('Redactor', () => {
  const r = new Redactor(uri);
  it('hides every form of the secret', () => {
    for (const f of forms()) {
      const out = r.redact(`failed: ${f} and more`);
      expect(out).not.toContain(f);
      expect(out).toContain('<redacted>');
    }
  });
  it('hides other URLs', () => {
    expect(r.redact('see mysql://x:y@h/db now')).not.toContain('x:y@');
  });
  it('sanitize drops the raw object, sql and config', () => {
    const raw = Object.assign(new Error(`Access denied ${password}`), { errno: 1045, sql: `SELECT '${password}'`, config: { password } });
    const clean = r.sanitize(raw) as Error & { sql?: string; config?: unknown };
    expect(clean.sql).toBeUndefined();
    expect(clean.config).toBeUndefined();
    expect(inspect(clean)).not.toContain(password);
    expect(clean.stack).not.toContain(password);
  });
  it('wrap keeps our own errors and redacts others', () => {
    const own = new PurgedLogsError('binlog.000001');
    expect(r.wrap(own)).toBe(own);
    const wrapped = r.wrap(new Error(`boom ${uri}`));
    expect(JSON.stringify(wrapped.toJSON())).not.toContain('db.example');
  });
  it('the check is able to fail', () => {
    expect(`x ${password}`).toContain(password);
  });
});
