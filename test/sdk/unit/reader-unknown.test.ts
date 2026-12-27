import { describe, expect, it } from 'vitest';
import { UndecodableEventError } from '../../../src/errors.js';
import { checkUnknown } from '../../../src/reader/zongji-reader.js';

const at = { file: 'binlog.000001', position: 500 };
const skip = new Set(['binlog.000001:500']);

describe('checkUnknown', () => {
  it('skips an Unknown event that the server named as a Stop at this position', () => {
    expect(() => checkUnknown({ nextPosition: 500, size: 0 }, at, skip)).not.toThrow();
  });
  it('refuses an Unknown event at any other position', () => {
    expect(() => checkUnknown({ nextPosition: 501, size: 0 }, { file: at.file, position: 501 }, skip)).toThrow(UndecodableEventError);
  });
  it('refuses the same position in another file', () => {
    expect(() => checkUnknown({ nextPosition: 500, size: 0 }, { file: 'binlog.000002', position: 500 }, skip)).toThrow(UndecodableEventError);
  });
  it('refuses when no position is listed', () => {
    expect(() => checkUnknown({ nextPosition: 500, size: 0 }, at, undefined)).toThrow(/Unrecognised binlog event/);
    expect(() => checkUnknown({ nextPosition: 500, size: 0 }, at, new Set())).toThrow(UndecodableEventError);
  });
  it('refuses a listed position whose event has a body', () => {
    expect(() => checkUnknown({ nextPosition: 500, size: 12 }, at, skip)).toThrow(UndecodableEventError);
  });
});
