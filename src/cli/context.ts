import type { CreateUndoOptions, Undo } from '../index.js';
import type { ExitCode } from './exit.js';
import type { Io } from './io.js';
import { Redactor } from '../redact.js';
import { resolveConnection, PASSWORD_FLAG_WARNING, type Resolved } from './connection.js';
import type { Common } from './options.js';

export interface Outcome {
  exitCode: ExitCode;
  /** The command result for `--json`. */
  result?: unknown;
  error?: { code: string; message: string; hint?: string; details?: unknown };
  warnings?: string[];
}

/** One run of a command. Text for people goes to stdout, or to stderr under `--json`, so stdout holds one JSON document only. */
export class Ctx {
  /** Hides the password and every URI. For driver and error text only: never for names, keys or row values. */
  scrub: (text: string) => string = (t) => t;
  #secrets: string[] = [];
  /** Set while a command is in the phase where an unnamed error means "unknown outcome". */
  phase: 'before-apply' | 'in-apply' = 'before-apply';
  #undo: Undo | undefined;

  constructor(
    readonly io: Io,
    readonly json: boolean,
    readonly debug: boolean,
    /** How an Undo is made. `main()` passes createUndo. A test passes one with stubbed settings readers. */
    private readonly factory: (options: CreateUndoOptions) => Undo,
  ) {}

  /** Adds a URI whose password must not appear. One Redactor holds them all, so a replacement is never scrubbed again. */
  addSecret(uri: string): void {
    this.#secrets.push(uri);
    const [first, ...more] = this.#secrets as [string, ...string[]];
    const redactor = new Redactor(first, ...more);
    this.scrub = (t) => redactor.redact(t);
  }

  /** The report: stdout in text mode. The lines are not scrubbed: they hold names and row values. Pass driver text through `scrub` first. */
  say(lines: string[]): void {
    const text = lines.map((l) => `${l}\n`).join('');
    if (this.json) this.io.err(text);
    else this.io.out(text);
  }

  /** Notes, warnings, prompts: always stderr. */
  note(lines: string[]): void {
    this.io.err(lines.map((l) => `${l}\n`).join(''));
  }

  async connect(args: Common): Promise<{ undo: Undo; conn: Resolved }> {
    const conn = await resolveConnection(args, this.io);
    this.addSecret(conn.uri);
    if (conn.passwordFlagUsed) this.note([PASSWORD_FLAG_WARNING]);
    const undo = this.factory({
      uri: conn.uri,
      ...(conn.tls ? { tls: true } : {}),
      ...(conn.allowPublicKeyRetrieval ? { allowPublicKeyRetrieval: true } : {}),
      ...(args.maxMemoryBytes !== undefined ? { maxMemoryBytes: args.maxMemoryBytes } : {}),
      ...(args.timeoutMs !== undefined ? { timeoutMs: args.timeoutMs } : {}),
    });
    this.#undo = undo;
    return { undo, conn };
  }

  /** Ctrl-C: close once. The pending call then settles with the error that tells what happened. */
  interrupt(): void {
    void this.#undo?.close();
  }

  async close(): Promise<void> {
    await this.#undo?.close().catch(() => undefined);
  }
}
