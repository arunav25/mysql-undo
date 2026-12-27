import { writeEvidence } from '../../spike/precision/evidence.js';
import { secretsOf } from '../../spike/safety/redact.js';

/** Collects named probe results for one test file and one server, then writes them as evidence. */
export class ProbeLog {
  private readonly data: Record<string, unknown> = {};
  constructor(
    private readonly name: string,
    private readonly version: string,
    private readonly uri: string,
  ) {}

  set(key: string, value: unknown): void {
    this.data[key] = value;
  }

  flush(extraSecrets: readonly string[] = []): void {
    writeEvidence(`probe-${this.name}-${this.version}.json`, { server: this.version, ...this.data }, [...secretsOf(this.uri), ...extraSecrets]);
  }
}

/** Describes an error without the message being trusted to be short. */
export function errorInfo(err: unknown): { code: string | number | undefined; message: string } {
  const e = err as { errno?: number; code?: string; message?: string };
  return { code: e.errno ?? e.code, message: String(e.message ?? err).slice(0, 300) };
}
