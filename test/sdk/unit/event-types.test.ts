import { describe, expect, it } from 'vitest';
import { EVENT_TYPES, STOP, classifyName } from '../../../src/binlog-events.js';

describe('binlog event table', () => {
  it('has a code, a source and a reason for every type, and unique names and codes', () => {
    for (const t of EVENT_TYPES) {
      expect(t.code).toBeGreaterThan(0);
      expect(t.source.length).toBeGreaterThan(0);
      expect(t.why.length).toBeGreaterThan(0);
    }
    expect(new Set(EVENT_TYPES.map((t) => t.name.toLowerCase())).size).toBe(EVENT_TYPES.length);
    expect(new Set(EVENT_TYPES.map((t) => t.code)).size).toBe(EVENT_TYPES.length);
  });
  it('knows Stop as type 3', () => {
    expect(STOP.code).toBe(3);
    expect(STOP.name).toBe('Stop');
  });
  it('uses the spelling of the server', () => {
    expect(classifyName('XA_prepare')?.role).toBe('handled');
    expect(classifyName('Update_rows_partial')?.role).toBe('handled');
  });
  it('keeps unproven types refused', () => {
    for (const n of ['Incident', 'Ignorable', 'Heartbeat', 'Transaction_context', 'View_change', 'Write_rows_v1']) {
      expect(classifyName(n)?.role).toBe('refused');
    }
    expect(classifyName('Unknown')).toBeUndefined();
    expect(classifyName('Made_up')).toBeUndefined();
  });
});
