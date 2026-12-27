// Helpers for the tests that check the documentation against the code.
import { readFileSync } from 'node:fs';
import ts from 'typescript';

export interface Fence {
  lang: string;
  body: string;
  /** 1-based line of the opening fence. */
  line: number;
}

export function fencedBlocks(md: string): Fence[] {
  const out: Fence[] = [];
  const lines = md.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const open = /^```(\w*)\s*$/.exec(lines[i] as string);
    if (!open) continue;
    const body: string[] = [];
    let j = i + 1;
    while (j < lines.length && !/^```\s*$/.test(lines[j] as string)) body.push(lines[j++] as string);
    out.push({ lang: open[1] as string, body: body.join('\n'), line: i + 1 });
    i = j;
  }
  return out;
}

/** The text under a heading, up to the next heading of the same or a higher level. Throws when the heading is absent. */
export function sectionByHeading(md: string, heading: string): string {
  const lines = md.split('\n');
  let inFence = false;
  let start = -1;
  let level = 0;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i] as string;
    if (/^```/.test(line)) inFence = !inFence;
    if (inFence) continue;
    const m = /^(#{1,6})\s+(.*?)\s*$/.exec(line);
    if (!m) continue;
    if (start >= 0 && (m[1] as string).length <= level) return lines.slice(start, i).join('\n');
    if (start < 0 && m[2] === heading) {
      start = i + 1;
      level = (m[1] as string).length;
    }
  }
  if (start < 0) throw new Error(`no heading "${heading}"`);
  return lines.slice(start).join('\n');
}

export function headings(md: string, level: number): string[] {
  const out: string[] = [];
  let inFence = false;
  for (const line of md.split('\n')) {
    if (/^```/.test(line)) inFence = !inFence;
    const m = !inFence && /^(#{1,6})\s+(.*?)\s*$/.exec(line);
    if (m && (m[1] as string).length === level) out.push(m[2] as string);
  }
  return out;
}

function literals(node: ts.TypeNode): string[] {
  if (ts.isUnionTypeNode(node)) return node.types.flatMap(literals);
  if (ts.isLiteralTypeNode(node) && ts.isStringLiteral(node.literal)) return [node.literal.text];
  return [];
}

/** The string literals of `type Name = 'a' | 'b'`, or of a property `prop` in `interface Name`. */
export function unionMembers(file: string, typeName: string, prop?: string): string[] {
  const sf = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.ES2023, true);
  let found: string[] = [];
  ts.forEachChild(sf, (n) => {
    if (!prop && ts.isTypeAliasDeclaration(n) && n.name.text === typeName) found = literals(n.type);
    if (prop && ts.isInterfaceDeclaration(n) && n.name.text === typeName) {
      for (const m of n.members) if (ts.isPropertySignature(m) && m.name.getText(sf) === prop && m.type) found = literals(m.type);
    }
  });
  return found;
}
