import { MemoryLimitError } from './errors.js';
import type { CellValue } from './types.js';

/** Counts an estimate of the heap held by buffered results. Throws when it passes the limit. */
export class MemoryMeter {
  #used = 0;
  readonly limit: number;

  readonly #hint: string | undefined;

  constructor(limit: number, hint?: string) {
    this.limit = limit;
    this.#hint = hint;
  }

  get used(): number {
    return this.#used;
  }

  add(bytes: number, position: string): void {
    this.#used += bytes;
    if (this.#used > this.limit) throw this.#hint === undefined ? new MemoryLimitError(this.limit, this.#used, position) : new MemoryLimitError(this.limit, this.#used, position, this.#hint);
  }

  release(bytes: number): void {
    this.#used = Math.max(0, this.#used - bytes);
  }
}

function cellSize(v: CellValue): number {
  if (v === null) return 0;
  if (typeof v === 'string') return 2 * v.length;
  if (typeof v === 'number') return 8;
  return v.length;
}

/** `96 + sum(16 + size(value))` per image. An upper-bound style estimate, not exact heap. */
export function estimateImage(row: Record<string, CellValue> | null): number {
  if (!row) return 0;
  let n = 96;
  for (const k of Object.keys(row)) n += 16 + cellSize(row[k] ?? null);
  return n;
}
