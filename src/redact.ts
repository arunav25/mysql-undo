import { ReaderError, UndoError } from './errors.js';

/** Hides the URI and the password, in every form they could appear in driver text. */
export class Redactor {
  readonly #pattern: RegExp | undefined;

  /** Several URIs can be given (the environment's, the flags', the final one): all are hidden in one pass. */
  constructor(uri: string, ...more: string[]) {
    const list = new Set<string>();
    for (const one of [uri, ...more]) this.#collect(one, list);
    // Longest first, so a long form is not left half replaced by a short one.
    const secrets = [...list].filter((s) => s.length > 0).sort((a, b) => b.length - a.length);
    this.#pattern = secrets.length === 0 ? undefined : new RegExp(secrets.map((x) => x.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'), 'g');
  }

  #collect(uri: string, list: Set<string>): void {
    list.add(uri);
    try {
      const u = new URL(uri);
      const decode = (x: string) => {
        try {
          return decodeURIComponent(x);
        } catch {
          return x;
        }
      };
      const user = decode(u.username);
      const pass = decode(u.password);
      if (u.password) {
        for (const p of [pass, u.password]) {
          list.add(p);
          list.add(encodeURIComponent(p));
          list.add(encodeURI(p));
          list.add(Buffer.from(p).toString('base64'));
          list.add(Buffer.from(`${user}:${p}`).toString('base64'));
        }
        list.add(`${user}:${pass}`);
        list.add(`${u.username}:${u.password}`);
      }
    } catch {
      // not a URL: only the whole text is a secret
    }
  }

  /** One pass over the text: a replacement is never searched again, so a one-letter password cannot cut `<redacted>` apart. */
  redact(text: string): string {
    const out = this.#pattern === undefined ? text : text.replace(this.#pattern, '<redacted>');
    return out.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"]*/gi, '<redacted>');
  }

  /** A fresh Error that holds only redacted text and the driver's numeric codes. The raw object is dropped. */
  sanitize(err: unknown): Error {
    const e = err as { message?: unknown; stack?: unknown; errno?: unknown; code?: unknown; sqlState?: unknown };
    const clean = new Error(this.redact(String(e?.message ?? err)));
    clean.stack = this.redact(String(e?.stack ?? clean.message)).slice(0, 4000);
    const extra = clean as Error & { errno?: number; code?: string; sqlState?: string };
    if (typeof e?.errno === 'number') extra.errno = e.errno;
    if (typeof e?.code === 'string') extra.code = e.code;
    if (typeof e?.sqlState === 'string') extra.sqlState = e.sqlState;
    return clean;
  }

  /** Keeps our own errors, turns anything else into a ReaderError with redacted text. */
  wrap(err: unknown): UndoError {
    if (err instanceof UndoError) return err;
    const clean = this.sanitize(err);
    return new ReaderError(`Binlog reader failed: ${clean.message.slice(0, 300)}`, clean);
  }
}
