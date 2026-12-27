import { ReaderError, UndecodableEventError } from '../errors.js';
import type { MemoryMeter } from '../memory.js';
import type { Raw, ReaderEvent } from '../reader/types.js';
import type { BinlogPosition } from '../types.js';

export interface RawChange {
  schema: string;
  table: string;
  op: 'insert' | 'update' | 'delete';
  columns: string[];
  before: Raw[] | null;
  after: Raw[] | null;
}

export interface RawTransaction {
  start: BinlogPosition;
  end: BinlogPosition;
  timeMs: number;
  changes: RawChange[];
  rowsQuery?: string;
  bytes: number;
}

const fmt = (p: BinlogPosition) => `${p.file}:${p.position}`;

function estimateRaw(values: Raw[] | null): number {
  if (!values) return 0;
  let n = 96;
  for (const v of values) {
    n += 16;
    if (typeof v === 'string') n += 2 * v.length;
    else if (Buffer.isBuffer(v)) n += v.length;
    else if (v !== null && v !== undefined) n += 8;
  }
  return n;
}

/**
 * Phase 2 state machine: reader events to committed transactions that touched the target table.
 * A group that is not committed is never kept. Anything it cannot classify is an error, not a guess.
 */
export class TransactionGrouper {
  readonly kept: RawTransaction[] = [];
  /** Event times of statements outside a transaction, by position, to date DDL sightings. */
  readonly statementTimes = new Map<string, number>();
  #open: (RawTransaction & { touched: boolean }) | null = null;

  constructor(
    private readonly meter: MemoryMeter,
    private readonly target: { schema: string; table: string },
    private readonly cutoffMs: number,
  ) {}

  push(e: ReaderEvent): void {
    // A transaction never spans two log files. An open one at a file change means the server crashed.
    const open = this.#open;
    if (open && e.at.file !== open.start.file) {
      this.#open = null;
      this.meter.release(open.bytes);
      if (open.touched) {
        throw new UndecodableEventError('Group', fmt(e.at), `A transaction has no end where the log file ${open.start.file} ends (the server probably crashed)`, 'table');
      }
    }
    switch (e.kind) {
      case 'begin':
        if (this.#open) throw new UndecodableEventError('Begin', fmt(e.at), 'A transaction starts inside another one');
        this.#open = { start: e.at, end: e.at, timeMs: e.timeMs, changes: [], bytes: 0, touched: false };
        return;
      case 'rows': {
        const g = this.#open;
        if (!g) throw new UndecodableEventError('Rows', fmt(e.at), 'A row event outside a transaction');
        let bytes = 0;
        for (const r of e.rows) bytes += estimateRaw(r.before) + estimateRaw(r.after);
        g.bytes += bytes;
        // Counted before the check, so the error shows the size that did not fit.
        for (const r of e.rows) g.changes.push({ schema: e.schema, table: e.table, op: e.op, columns: e.columns, before: r.before, after: r.after });
        if (e.schema === this.target.schema && e.table === this.target.table) g.touched = true;
        this.meter.add(bytes, fmt(e.at));
        return;
      }
      case 'rowsQuery':
        if (this.#open) this.#open.rowsQuery = e.text;
        return;
      case 'commit': {
        const g = this.#open;
        this.#open = null;
        if (!g) return;
        g.end = e.at;
        if (g.touched && g.timeMs >= this.cutoffMs) this.kept.push(g);
        else this.meter.release(g.bytes);
        return;
      }
      case 'rollback':
      case 'xa': {
        const g = this.#open;
        this.#open = null;
        if (g?.touched) throw new UndecodableEventError(e.kind, fmt(e.at), 'Cannot tell which rows were committed', 'table');
        if (g) this.meter.release(g.bytes);
        return;
      }
      case 'statement':
        this.statementTimes.set(fmt(e.at), e.timeMs);
        return;
    }
  }

  /** Call when the stream ends. */
  finish(end: BinlogPosition): void {
    const g = this.#open;
    this.#open = null;
    if (g?.touched) throw new UndecodableEventError('Group', fmt(end), 'A transaction has no end before the end position', 'table');
    if (g) this.meter.release(g.bytes);
  }
}

export function assertSameShape(columns: number, defs: number, schema: string, table: string): void {
  if (columns !== defs) throw new ReaderError(`${schema}.${table}: the event has ${columns} columns, the table has ${defs}`);
}
