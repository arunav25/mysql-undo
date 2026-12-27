import { spawn } from 'node:child_process';
import { tmpdir } from 'node:os';
import { BIN } from './cli.js';

const quote = (s: string) => `'${s.replaceAll("'", "'\\''")}'`;

export interface PtyStep {
  /** Wait until the output so far contains this text, then send `send`. */
  expect: string;
  send: string;
}

export interface PtyResult {
  code: number | null;
  /** Everything the terminal showed, including what was typed (echo). */
  output: string;
  ms: number;
}

/**
 * Runs the binary in a pseudo-terminal made by util-linux `script`, answers each prompt in order, and waits for the exit.
 * Stdin, stdout and stderr are all the terminal.
 */
export function runInPty(args: string[], env: Record<string, string>, steps: PtyStep[], cwd: string = tmpdir(), timeoutMs = 60_000): Promise<PtyResult> {
  return new Promise((res, rej) => {
    const started = Date.now();
    const cmd = [process.execPath, BIN, ...args].map(quote).join(' ');
    const child = spawn('script', ['-qec', cmd, '/dev/null'], { cwd, env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), TERM: 'dumb', ...env }, stdio: ['pipe', 'pipe', 'pipe'] });
    let output = '';
    let next = 0;
    const feed = () => {
      while (next < steps.length && output.includes((steps[next] as PtyStep).expect)) {
        child.stdin.write((steps[next] as PtyStep).send);
        output += '\u0000sent\u0000';
        next++;
      }
    };
    const onData = (d: Buffer) => {
      output += d.toString('utf8');
      feed();
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
    child.on('error', rej);
    child.on('close', (code) => {
      clearTimeout(timer);
      res({ code, output: output.replaceAll('\u0000sent\u0000', ''), ms: Date.now() - started });
    });
  });
}
