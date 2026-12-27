import type { ColumnInfo, Row, TableInfo, UniqueKey } from '../types.js';
import { canon, classOf } from './literal.js';

/** Primary key, else a unique index that is NOT NULL, whole-column, not functional and has no FLOAT/DOUBLE or generated part. */
export function chooseKey(info: TableInfo): UniqueKey | null {
  const cols = new Map(info.columns.map((c) => [c.name, c]));
  const usable = (c: ColumnInfo | undefined) => c !== undefined && !c.nullable && !c.generated && classOf(c) !== 'float' && classOf(c) !== 'json' && classOf(c) !== 'unsupported';
  return (
    (info.uniqueKeys ?? []).find(
      (k) => !k.nullable && !k.prefix && !k.expression && k.columns.length > 0 && k.columns.every((n) => usable(cols.get(n))),
    ) ?? null
  );
}

/** Unique indexes whose collisions can be checked by value: whole columns only. */
export const isCheckable = (k: UniqueKey): boolean => !k.prefix && !k.expression && k.columns.length > 0;

export function keyOf(columns: string[], row: Row): Record<string, Row[string]> {
  const out: Record<string, Row[string]> = {};
  for (const c of columns) {
    const v = row[c];
    if (v === undefined) throw new Error(`row has no column ${c}`);
    out[c] = v;
  }
  return out;
}

export const keyString = (columns: string[], row: Row): string => JSON.stringify(columns.map((c) => canon(row[c] ?? null)));

/** Tuple of an index in a row as map text, or null when a part is NULL (NULLs never collide). */
export function tupleString(table: string, key: UniqueKey, row: Row): string | null {
  const parts: string[] = [];
  for (const c of key.columns) {
    const v = row[c];
    if (v === undefined || v === null) return null;
    parts.push(canon(v));
  }
  return JSON.stringify([table, key.name, parts]);
}
