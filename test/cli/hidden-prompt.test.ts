import { EventEmitter } from 'node:events';
import { describe, expect, it } from 'vitest';
import { TerminalPrompter, type PromptStreams } from '../../src/cli/io.js';

function fake(rawThrows = false) {
  const calls: string[] = [];
  const stdin = new EventEmitter() as EventEmitter & Record<string, unknown>;
  stdin.isTTY = true;
  stdin.setRawMode = (on: boolean) => {
    calls.push(`raw:${on}`);
    if (on && rawThrows) throw new Error('no raw mode');
    return stdin;
  };
  stdin.resume = () => void calls.push('resume');
  stdin.pause = () => void calls.push('pause');
  const stderr = { isTTY: true, write: (t: string) => void calls.push(`write:${JSON.stringify(t)}`) };
  const origOn = stdin.on.bind(stdin);
  stdin.on = (ev: string, fn: (...a: unknown[]) => void) => {
    calls.push(`on:${ev}`);
    return origOn(ev, fn);
  };
  const prompter = new TerminalPrompter({ stdin, stderr } as unknown as PromptStreams);
  return { calls, stdin, prompter };
}

describe('hidden prompt order', () => {
  it('turns echo off and listens before the question is written', async () => {
    const { calls, stdin, prompter } = fake();
    const p = prompter.hidden('Password: ');
    const q = calls.indexOf('write:"Password: "');
    expect(q).toBeGreaterThan(-1);
    expect(calls.indexOf('raw:true')).toBeLessThan(q);
    expect(calls.indexOf('on:data')).toBeLessThan(q);
    stdin.emit('data', Buffer.from('secret\r'));
    expect(await p).toBe('secret');
    expect(calls).toContain('raw:false');
  });

  it('does not ask when raw mode fails', async () => {
    const { calls, prompter } = fake(true);
    expect(await prompter.hidden('Password: ')).toBeNull();
    expect(calls.some((c) => c.startsWith('write:"Password'))).toBe(false);
  });

  it.each([['Ctrl-C', '\u0003'], ['Ctrl-D', '\u0004']])('restores echo on %s', async (_n, key) => {
    const { calls, stdin, prompter } = fake();
    const p = prompter.hidden('Password: ');
    stdin.emit('data', Buffer.from('ab' + key));
    expect(await p).toBeNull();
    expect(calls).toContain('raw:false');
  });

  it.each(['end', 'close'])('resolves to null and restores echo when input emits %s', async (ev) => {
    const { calls, stdin, prompter } = fake();
    const p = prompter.hidden('Password: ');
    stdin.emit(ev);
    expect(await p).toBeNull();
    expect(calls).toContain('raw:false');
  });
});
