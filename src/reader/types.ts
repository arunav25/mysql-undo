// The only types the grouping code sees. No zongji type passes this file.
import type { BinlogPosition } from '../types.js';

export type Raw = unknown;

export type ReaderEvent =
  | { kind: 'begin'; at: BinlogPosition; timeMs: number }
  | {
      kind: 'rows';
      at: BinlogPosition;
      timeMs: number;
      schema: string;
      table: string;
      op: 'insert' | 'update' | 'delete';
      /** Column names in event order, as the reader knows them. */
      columns: string[];
      rows: Array<{ before: Raw[] | null; after: Raw[] | null }>;
    }
  | { kind: 'commit'; at: BinlogPosition; via: 'xid' | 'query' }
  | { kind: 'rollback'; at: BinlogPosition }
  | { kind: 'statement'; at: BinlogPosition; schema: string; sql: string; timeMs: number }
  | { kind: 'rowsQuery'; at: BinlogPosition; text: string }
  | { kind: 'xa'; at: BinlogPosition };

export interface StreamControl {
  signal: AbortSignal;
  timeoutMs: number;
  serverId: number;
}

export interface StreamRange {
  start: BinlogPosition;
  end: BinlogPosition;
  schemas: ReadonlySet<string>;
  /** "file:endPos" of events that phase 1 named as a Stop. Only an Unknown event ending there is skipped. */
  skippable?: ReadonlySet<string>;
}

export interface BinlogReader {
  /** Header time (ms) of the first event of a binary log file. */
  probeFileStart(file: string, firstEventEnd: number, ctl: StreamControl): Promise<number>;
  /** Reads from `start` and stops at `end`. Never tails. */
  stream(
    range: StreamRange,
    sink: (e: ReaderEvent) => void,
    ctl: StreamControl,
  ): Promise<void>;
}
