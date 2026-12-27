import { describe, expect, it } from 'vitest';
import { UndecodableEventError } from '../../../src/errors.js';
import { TransactionGrouper } from '../../../src/group/transactions.js';
import { MemoryMeter } from '../../../src/memory.js';
import type { ReaderEvent } from '../../../src/reader/types.js';

const target = { schema: 'd', table: 't' };
const at = (n: number, file = 'binlog.000001') => ({ file, position: n });
const begin = (n: number, file?: string): ReaderEvent => ({ kind: 'begin', at: at(n, file), timeMs: 1000 });
const rows = (n: number, table: string, file?: string): ReaderEvent => ({
  kind: 'rows', at: at(n, file), timeMs: 1000, schema: 'd', table, op: 'insert', columns: ['id'], rows: [{ before: null, after: [n] }],
});
const commit = (n: number, file?: string): ReaderEvent => ({ kind: 'commit', at: at(n, file), via: 'xid' });

describe('TransactionGrouper across a file boundary', () => {
  it('refuses an open transaction on the target when the next file starts', () => {
    const g = new TransactionGrouper(new MemoryMeter(1e6), target, 0);
    g.push(begin(10));
    g.push(rows(20, 't'));
    expect(() => g.push(begin(4, 'binlog.000002'))).toThrow(UndecodableEventError);
    expect(g.kept).toHaveLength(0);
  });
  it('drops an open transaction on another table and releases its memory', () => {
    const meter = new MemoryMeter(1e6);
    const g = new TransactionGrouper(meter, target, 0);
    g.push(begin(10));
    g.push(rows(20, 'other'));
    g.push(begin(100, 'binlog.000002'));
    g.push(rows(120, 't', 'binlog.000002'));
    g.push(commit(130, 'binlog.000002'));
    expect(g.kept).toHaveLength(1);
    expect(g.kept[0]?.start.file).toBe('binlog.000002');
    expect(g.kept[0]?.changes).toHaveLength(1);
    expect(meter.used).toBe(g.kept[0]?.bytes);
  });
  it('does not join a commit of the next file to the old transaction', () => {
    const g = new TransactionGrouper(new MemoryMeter(1e6), target, 0);
    g.push(begin(10));
    g.push(rows(20, 'other'));
    g.push(commit(30, 'binlog.000002'));
    expect(g.kept).toHaveLength(0);
  });
  it('still refuses nesting inside one file', () => {
    const g = new TransactionGrouper(new MemoryMeter(1e6), target, 0);
    g.push(begin(10));
    expect(() => g.push(begin(20))).toThrow(/starts inside another one/);
  });
});
