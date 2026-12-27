import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DecodeProfile } from '../reader/types.js';
import type { Verdict } from './canon.js';

export const OUTPUT_DIR = join(dirname(fileURLToPath(import.meta.url)), '..', 'output');

export interface PrecisionCell {
  server: string;
  profile: DecodeProfile;
  type: string;
  caseName: string;
  image: 'before' | 'after';
  verdict: Verdict;
  serverValue: string;
  readerValue: string | null;
  readerJsType: string;
  note?: string;
}

export interface PrecisionEvidence {
  environment: Record<string, string>;
  cells: PrecisionCell[];
}

/** Refuses to write a file that holds a secret or a connection URI. */
export function writeEvidence(name: string, data: unknown, secrets: readonly string[]): string {
  const text = JSON.stringify(data, null, 2);
  for (const s of secrets) {
    if (s && text.includes(s)) throw new Error(`Refusing to write ${name}: it contains a secret`);
  }
  if (/:\/\/[^\s"]*@/.test(text)) throw new Error(`Refusing to write ${name}: it contains a connection URI`);
  mkdirSync(OUTPUT_DIR, { recursive: true });
  const file = join(OUTPUT_DIR, name);
  writeFileSync(file, `${text}\n`, { mode: 0o600 });
  return file;
}

/** Short form of a long value for the report. The comparison itself always used the full value. */
export function clip(s: string, max = 240): string {
  return s.length <= max ? s : `${s.slice(0, max)}… (${s.length} chars)`;
}
