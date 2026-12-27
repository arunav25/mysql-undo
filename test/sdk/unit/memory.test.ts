import { describe, expect, it } from 'vitest';
import { MemoryLimitError } from '../../../src/errors.js';
import { MemoryMeter, estimateImage } from '../../../src/memory.js';

describe('MemoryMeter', () => {
  it('allows exactly the limit and throws one byte over', () => {
    const m = new MemoryMeter(100);
    m.add(100, 'f:1');
    expect(() => m.add(1, 'f:2')).toThrow(MemoryLimitError);
  });
  it('release makes room', () => {
    const m = new MemoryMeter(100);
    m.add(90, 'f:1');
    m.release(90);
    m.add(100, 'f:2');
    expect(m.used).toBe(100);
  });
  it('the error names the limit, the size, the position and the fix', () => {
    const err = (() => {
      try {
        new MemoryMeter(10).add(20, 'binlog.000001:99');
      } catch (e) {
        return e as MemoryLimitError;
      }
      throw new Error('no error');
    })();
    expect(err.limitBytes).toBe(10);
    expect(err.observedBytes).toBe(20);
    expect(err.position).toBe('binlog.000001:99');
    expect(err.hint).toMatch(/narrower `since`/);
  });
  it('estimates rows by their content', () => {
    expect(estimateImage(null)).toBe(0);
    const small = estimateImage({ a: 1 });
    expect(estimateImage({ a: Buffer.alloc(1000) })).toBeGreaterThan(small + 900);
    expect(estimateImage({ a: 'x'.repeat(1000) })).toBeGreaterThan(small + 1900);
  });
});
