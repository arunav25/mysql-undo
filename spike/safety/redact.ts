import { ReaderRefusal } from '../reader/types.js';

/** Replaces each secret, its URL-encoded form, and any scheme://user:pass@ token. */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text;
  for (const s of secrets) {
    if (!s) continue;
    for (const variant of new Set([s, encodeURIComponent(s), encodeURI(s)])) out = out.split(variant).join('<redacted>');
  }
  return out.replace(/[a-z][a-z0-9+.-]*:\/\/[^\s'"]*/gi, '<redacted>');
}

export function secretsOf(uri: string): string[] {
  const u = new URL(uri);
  const list = [uri];
  if (u.password) list.push(decodeURIComponent(u.password), u.password);
  return list;
}

export function toRefusal(err: unknown, secrets: readonly string[]): ReaderRefusal {
  if (err instanceof ReaderRefusal) return new ReaderRefusal(err.code, redact(err.detail, secrets));
  const e = err as { errno?: number; code?: string; message?: string };
  const message = redact(e.message ?? String(err), secrets);
  if (e.errno === 1045 || e.errno === 1227 || e.code === 'ER_ACCESS_DENIED_ERROR') {
    return new ReaderRefusal('privilege', `Access denied: ${message}`);
  }
  if (e.code === 'ECONNREFUSED' || e.code === 'ENOTFOUND' || e.code === 'ETIMEDOUT') {
    return new ReaderRefusal('connect-failed', `Could not connect to the server: ${message}`);
  }
  return new ReaderRefusal('reader-error', `Binlog reader error: ${message}`);
}
