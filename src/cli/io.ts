import { createInterface } from 'node:readline';
import { safeStream } from './sanitize.js';

/** What the commands need from the terminal. `main()` takes one, so tests can pass a fake. Nothing reaches it from flags or the environment. */
export interface Prompter {
  /** Stdin and stderr are terminals, so a person can answer. */
  readonly interactive: boolean;
  /** Null when the input ended or the person pressed Ctrl-C. */
  line(question: string): Promise<string | null>;
  /** Input without echo. Null when it ended. */
  hidden(question: string): Promise<string | null>;
}

export interface Io {
  out(text: string): void;
  err(text: string): void;
  env: NodeJS.ProcessEnv;
  cwd: string;
  prompter: Prompter;
  /** Registers a Ctrl-C handler. Returns the function that removes it. */
  onInterrupt(handler: () => void): () => void;
}

export interface PromptStreams {
  stdin: NodeJS.ReadStream;
  stderr: NodeJS.WriteStream;
}

export class TerminalPrompter implements Prompter {
  constructor(private readonly streams: PromptStreams = { stdin: process.stdin, stderr: process.stderr }) {}

  get interactive(): boolean {
    return Boolean(this.streams.stdin.isTTY && this.streams.stderr.isTTY);
  }

  line(question: string): Promise<string | null> {
    if (!this.interactive) return Promise.resolve(null);
    return new Promise((resolve) => {
      const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: true });
      let answered = false;
      rl.on('SIGINT', () => rl.close());
      rl.on('close', () => {
        if (!answered) resolve(null);
      });
      rl.question(question, (a) => {
        answered = true;
        rl.close();
        resolve(a);
      });
    });
  }

  hidden(question: string): Promise<string | null> {
    if (!this.interactive) return Promise.resolve(null);
    const { stdin, stderr } = this.streams;
    return new Promise((resolve) => {
      let value = '';
      let done = false;
      const finish = (result: string | null) => {
        if (done) return;
        done = true;
        stdin.off('data', onData);
        stdin.off('end', onEnd);
        stdin.off('close', onEnd);
        try {
          stdin.setRawMode(false);
        } catch {
          // Nothing more can be done; the prompt is over.
        }
        stdin.pause();
        stderr.write('\n');
        resolve(result);
      };
      const onEnd = () => finish(null);
      const onData = (chunk: Buffer) => {
        for (const ch of chunk.toString('utf8')) {
          if (ch === '\r' || ch === '\n') return finish(value);
          if (ch === '\u0003' || ch === '\u0004') return finish(null);
          if (ch === '\u007f' || ch === '\b') value = [...value].slice(0, -1).join('');
          else value += ch;
        }
      };
      // Echo off and listener attached first: the question must never be visible while echo is on.
      try {
        stdin.setRawMode(true);
      } catch {
        // Cannot turn echo off, so do not ask.
        stdin.setRawMode?.(false);
        resolve(null);
        return;
      }
      stdin.on('data', onData);
      stdin.on('end', onEnd);
      stdin.on('close', onEnd);
      stdin.resume();
      stderr.write(question);
    });
  }
}

/** The real terminal. Everything written is filtered once more: no control character leaves except the line break. */
export function realIo(): Io {
  return {
    out: (t) => void process.stdout.write(safeStream(t)),
    err: (t) => void process.stderr.write(safeStream(t)),
    env: process.env,
    cwd: process.cwd(),
    prompter: new TerminalPrompter(),
    onInterrupt: (h) => {
      process.on('SIGINT', h);
      return () => void process.off('SIGINT', h);
    },
  };
}
