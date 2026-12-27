/** False for a string with a lone surrogate: it has no UTF-8 form. */
export const wellFormed = (s: string): boolean => Buffer.from(s, 'utf8').toString('utf8') === s;

/** A name is writable when it has no NUL or control character (a raw newline would end a comment line) and valid UTF-16. */
export function isSafeIdent(name: string): boolean {
  return name.length > 0 && name.length <= 256 && ![...name].some((ch) => ch.charCodeAt(0) < 0x20 || ch.charCodeAt(0) === 0x7f) && wellFormed(name);
}

/** Backtick quoting. Backticks are doubled. Callers check `isSafeIdent` first. */
export function quoteIdent(name: string): string {
  return `\`${name.replaceAll('`', '``')}\``;
}

export function quoteTable(schema: string, table: string): string {
  return `${quoteIdent(schema)}.${quoteIdent(table)}`;
}
