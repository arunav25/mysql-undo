// Prints the precision evidence as Markdown.
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { OUTPUT_DIR, type PrecisionCell } from '../precision/evidence.js';

interface File {
  environment: Record<string, string>;
  cells: PrecisionCell[];
}

const files = readdirSync(OUTPUT_DIR).filter((f) => /^precision-[\d.]+\.json$/.test(f)).sort();
const data = files.map((f) => JSON.parse(readFileSync(join(OUTPUT_DIR, f), 'utf8')) as File);
const servers = data.map((d) => d.cells[0]?.server ?? '?');
const profiles = ['default', 'strict', 'strict-utf8mb4'] as const;
const mode = process.argv[2] ?? 'matrix';

const verdictOf = (cells: PrecisionCell[]): string => {
  if (cells.length === 0) return 'n/a';
  const bad = cells.filter((c) => c.verdict !== 'exact');
  return bad.length === 0 ? 'exact' : `${bad[0]?.verdict ?? 'lossy'} (${bad.map((b) => b.image).join('+')})`;
};

const caseKeys = [...new Set((data[0]?.cells ?? []).map((c) => `${c.type}\u0000${c.caseName}`))];

if (mode === 'matrix') {
  const head = ['Type', 'Case', ...servers.flatMap((s) => profiles.map((p) => `${s} ${p}`))];
  console.log(`| ${head.join(' | ')} |`);
  console.log(`| ${head.map(() => '---').join(' | ')} |`);
  for (const key of caseKeys) {
    const [type, name] = key.split('\u0000') as [string, string];
    const row = data.flatMap((d) =>
      profiles.map((p) => verdictOf(d.cells.filter((c) => c.type === type && c.caseName === name && c.profile === p))),
    );
    console.log(`| ${type} | ${name} | ${row.join(' | ')} |`);
  }
} else if (mode === 'detail') {
  // detail: every non-exact cell, with the server value and the reader value
  for (const d of data) {
    for (const c of d.cells.filter((x) => x.verdict !== 'exact')) {
      console.log(`${c.server} | ${c.profile} | ${c.type} / ${c.caseName} | ${c.image} | server: ${c.serverValue} | reader (${c.readerJsType}): ${c.readerValue ?? ''} | ${c.note ?? ''}`);
    }
  }
}

// Summary by type: `npm run spike:matrix -- summary`
if (mode === 'summary') {
  interface RestoreFile {
    results: Array<{ profile: string; type: string; caseName: string; result: string; detail?: string }>;
  }
  const restore = servers.map((s) => JSON.parse(readFileSync(join(OUTPUT_DIR, `restore-matrix-${s}.json`), 'utf8')) as RestoreFile);
  const group = (t: string) => (t.startsWith('NULL / ') ? 'NULL' : t);
  const groups = [...new Set((data[0]?.cells ?? []).map((c) => group(c.type)))];
  const cell = (n: number, bad: number) => (bad === 0 ? 'exact' : `lossy ${bad}/${n}`);
  const head = ['Type', 'Cases', ...servers.map((s) => `${s} zongji defaults`), ...servers.map((s) => `${s} best options`), ...servers.map((s) => `${s} restored table`)];
  console.log(`| ${head.join(' | ')} |`);
  console.log(`| ${head.map(() => '---').join(' | ')} |`);
  for (const g of groups) {
    const names = [...new Set((data[0]?.cells ?? []).filter((c) => group(c.type) === g).map((c) => `${c.type}\u0000${c.caseName}`))];
    const reader = (d: File, profile: string) => {
      const bad = names.filter((k) => d.cells.some((c) => `${c.type}\u0000${c.caseName}` === k && c.profile === profile && c.verdict !== 'exact')).length;
      return cell(names.length, bad);
    };
    const rest = (r: RestoreFile) => {
      const bad = names.filter((k) => r.results.some((x) => `${x.type}\u0000${x.caseName}` === k && x.profile === 'strict-utf8mb4' && x.result !== 'exact')).length;
      return bad === 0 ? 'exact' : `differs/refused ${bad}/${names.length}`;
    };
    console.log(`| ${g} | ${names.length} | ${data.map((d) => reader(d, 'default')).join(' | ')} | ${data.map((d) => reader(d, 'strict-utf8mb4')).join(' | ')} | ${restore.map(rest).join(' | ')} |`);
  }
}
