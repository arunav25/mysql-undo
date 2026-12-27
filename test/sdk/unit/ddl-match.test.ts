import { describe, expect, it } from 'vitest';
import { statementTouchesTable as touch } from '../../../src/window/ddl-match.js';

const S = 'shop';
const T = 'users';

describe('statementTouchesTable', () => {
  it('finds DDL naming the table, in any quoting and case', () => {
    expect(touch('ALTER TABLE shop.users ADD COLUMN x INT', S, T)).toBe('ddl');
    expect(touch('ALTER TABLE `shop`.`users` ADD COLUMN x INT /* xid=5 */', S, T)).toBe('ddl');
    expect(touch('use `shop`; alter table USERS add column x int', S, T)).toBe('ddl');
    expect(touch('RENAME TABLE shop.users TO shop.old', S, T)).toBe('ddl');
    expect(touch('TRUNCATE TABLE shop.users', S, T)).toBe('ddl');
    expect(touch('DROP DATABASE shop', S, T)).toBe('ddl');
    expect(touch('/* c */ ALTER TABLE shop.users DROP COLUMN x', S, T)).toBe('ddl');
  });
  it('ignores other tables, other schemas and housekeeping', () => {
    expect(touch('ALTER TABLE shop.orders ADD COLUMN x INT', S, T)).toBeNull();
    expect(touch('use `shop`; ALTER TABLE orders ADD COLUMN x INT', S, T)).toBeNull();
    expect(touch('ALTER TABLE other.users ADD COLUMN x INT', S, T)).toBeNull();
    expect(touch('use `other`; ALTER TABLE users ADD COLUMN x INT', S, T)).toBeNull();
    expect(touch('CREATE DATABASE shop2', S, T)).toBeNull();
    expect(touch('CREATE TABLE shop.users (id INT)', S, T)).toBeNull();
    expect(touch('DROP DATABASE other', S, T)).toBeNull();
    expect(touch('FLUSH PRIVILEGES', S, T)).toBeNull();
    expect(touch('CREATE USER x@y', S, T)).toBeNull();
  });
  it('treats unclassifiable text in the schema as touching', () => {
    expect(touch('use `shop`; WHATEVER 1', S, T)).toBe('ddl');
    expect(touch('WHATEVER 1', S, T)).toBeNull();
  });
  it('recognises statement-format DML in the schema', () => {
    expect(touch('use `shop`; INSERT INTO t VALUES (1)', S, T)).toBe('dml');
    expect(touch('use `other`; INSERT INTO t VALUES (1)', S, T)).toBeNull();
    expect(touch('UPDATE shop.users SET a=1', S, T)).toBe('dml');
  });
});
