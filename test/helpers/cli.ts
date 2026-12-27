import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

export const BIN = resolve('dist/cli/bin.js');

export interface CliResult {
  code: number | null;
  stdout: Buffer;
  stderr: Buffer;
  out: string;
  err: string;
  /** Wall time in ms. */
  ms: number;
}

export interface RunOptions {
  cwd?: string;
  /** The whole environment. The test's own environment is never inherited, so DATABASE_URL is only what the test gives. */
  env?: Record<string, string>;
  /** Written to stdin, then stdin is closed unless `keepStdinOpen`. */
  input?: string;
  keepStdinOpen?: boolean;
  timeoutMs?: number;
}

/** Runs the built binary with pipes (so no terminal). */
export function runCli(args: string[], opts: RunOptions = {}): Promise<CliResult> {
  return new Promise((res, rej) => {
    const started = Date.now();
    const child = spawn(process.execPath, [BIN, ...args], {
      cwd: opts.cwd ?? tmpdir(),
      env: { PATH: process.env.PATH ?? '', HOME: tmpdir(), ...opts.env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (d: Buffer) => out.push(d));
    child.stderr.on('data', (d: Buffer) => err.push(d));
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
    }, opts.timeoutMs ?? 60_000);
    child.on('error', rej);
    child.on('close', (code) => {
      clearTimeout(timer);
      const stdout = Buffer.concat(out);
      const stderr = Buffer.concat(err);
      res({ code, stdout, stderr, out: stdout.toString('utf8'), err: stderr.toString('utf8'), ms: Date.now() - started });
    });
    if (opts.input !== undefined) child.stdin.write(opts.input);
    if (!opts.keepStdinOpen) child.stdin.end();
  });
}

/** Parses stdout as exactly one JSON document. Throws when anything else is there. */
export function jsonOf(r: CliResult): Record<string, any> { // eslint-disable-line @typescript-eslint/no-explicit-any
  return JSON.parse(r.out) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
}

export function tempDir(): { dir: string; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'undo-cli-'));
  return { dir, done: () => rmSync(dir, { recursive: true, force: true }) };
}


export interface FakeIo {
  io: import('../../src/cli/io.js').Io;
  out: () => string;
  err: () => string;
}

/** An Io for in-process runs of main(). No terminal: the prompter answers nothing. */
export function fakeIo(env: Record<string, string>, cwd: string = tmpdir()): FakeIo {
  let out = '';
  let err = '';
  return {
    io: {
      out: (t) => void (out += t),
      err: (t) => void (err += t),
      env,
      cwd,
      prompter: { interactive: false, line: () => Promise.resolve(null), hidden: () => Promise.resolve(null) },
      onInterrupt: () => () => undefined,
    },
    out: () => out,
    err: () => err,
  };
}
