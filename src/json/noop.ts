import type { CellValue, ColumnInfo, Row } from '../types.js';
import { cellsEqual, classOf } from '../plan/literal.js';

/**
 * MySQL skips an UPDATE whose new JSON value is *equal* to the stored one, even when the stored document
 * differs (`2` and `2.0`, `0.0` and `-0.0`). Such a restore would change nothing and a client with
 * CLIENT_FOUND_ROWS would still count the row as updated. This detects when two canonical JSON texts could be
 * equal to the server while being different text. It errs on the side of "possible": unsure means refuse.
 */

const NUMBER_RUN = /[-+0-9.eE]+/y;
const INTEGER = /^-?\d+$/;

/** Splits canonical text into its shape (numbers replaced by a marker that cannot appear outside strings) and its numbers. */
function split(text: string): { shape: string; numbers: string[] } {
  let shape = '';
  const numbers: string[] = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i] as string;
    if (ch === '"') {
      let j = i + 1;
      while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      shape += text.slice(i, j + 1);
      i = j + 1;
    } else if (ch === '-' || (ch >= '0' && ch <= '9')) {
      NUMBER_RUN.lastIndex = i;
      const m = NUMBER_RUN.exec(text) as RegExpExecArray;
      numbers.push(m[0]);
      shape += 'N';
      i += m[0].length;
    } else {
      shape += ch;
      i += 1;
    }
  }
  return { shape, numbers };
}

/** True when the server could treat the two different texts as the same JSON value. */
export function jsonTextsMayBeEqual(a: string, b: string): boolean {
  if (a === b) return false; // identical text: nothing to restore
  const x = split(a);
  const y = split(b);
  if (x.shape !== y.shape || x.numbers.length !== y.numbers.length) return false; // structure, strings or literals differ
  return x.numbers.some((n, i) => {
    const m = y.numbers[i] as string;
    if (n === m) return false;
    if (INTEGER.test(n) && INTEGER.test(m)) return false; // different integers are different values
    const p = Number(n);
    const q = Number(m);
    return !(Number.isFinite(p) && Number.isFinite(q)) || p === q; // a double equals an integer only when it is that integer rounded to a double, so differing roundings are different values; also 0.0 and -0.0
  });
}

/**
 * JSON columns of an update that the server may skip: every other column is unchanged, so the server decides
 * by JSON equality alone. When another column changes, the server writes the whole row and the JSON bytes with it.
 */
export function jsonSkippedByServer(columns: readonly ColumnInfo[], expect: Row, target: Row): string[] {
  const live = columns.filter((c) => !c.generated);
  const jsonCols = live.filter((c) => classOf(c) === 'json');
  if (jsonCols.length === 0) return [];
  const otherChanged = live.some((c) => classOf(c) !== 'json' && !cellsEqual(expect[c.name] ?? null, target[c.name] ?? null));
  if (otherChanged) return [];
  return jsonCols
    .filter((c) => {
      const a: CellValue = expect[c.name] ?? null;
      const b: CellValue = target[c.name] ?? null;
      return typeof a === 'string' && typeof b === 'string' && jsonTextsMayBeEqual(a, b);
    })
    .map((c) => c.name);
}

export const jsonSkipMessage = (name: string, cols: string[]) =>
  `${name}.${cols.join(', ')}: MySQL skips an UPDATE that sets a JSON value equal to the stored one (for example 2 and 2.0), so this value cannot be restored exactly. ` +
  'Restore it by hand: set the column to another value, then to the wanted one.';
