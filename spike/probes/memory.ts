// Memory probe: a WHERE-less UPDATE of 200,000 rows, read by a child with a 96 MiB heap cap.
// Run with `npm run spike:memory`. Not part of `npm test`. Writes spike/output/memory-<version>.json.
import { spawn } from 'node:child_process';
import { servers } from '../../test/helpers/servers.js';
import { openSession } from '../reader/connection.js';
import { getBinlogPosition } from '../reader/position.js';
import { writeEvidence } from '../precision/evidence.js';
import { secretsOf } from '../safety/redact.js';
import { SpikeRegistry } from '../safety/registry.js';
import type { BinlogPosition } from '../reader/types.js';

interface ChildResult {
  exitCode: number | null;
  elapsedMs: number;
  summary: Record<string, unknown> | null;
  stderr: string;
}

function runChild(uri: string, db: string, start: BinlogPosition, end: BinlogPosition, heapMiB: number): Promise<ChildResult> {
  return new Promise((resolve) => {
    const t0 = Date.now();
    const child = spawn(
      process.execPath,
      [`--max-old-space-size=${heapMiB}`, '--import', 'tsx', 'spike/cli/read-range.ts', '--db', db, '--start-file', start.file, '--start-pos', String(start.position), '--end-file', end.file, '--end-pos', String(end.position), '--timeout-ms', '300000'],
      { env: { ...process.env, SPIKE_DATABASE_URL: uri }, stdio: ['ignore', 'pipe', 'pipe'] },
    );
    const killer = setTimeout(() => child.kill('SIGKILL'), 400_000);
    let out = '';
    let err = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('close', (code) => {
      clearTimeout(killer);
      let summary: Record<string, unknown> | null = null;
      try {
        summary = JSON.parse(out) as Record<string, unknown>;
      } catch {
        // leave null: the stderr tells why
      }
      resolve({ exitCode: code, elapsedMs: Date.now() - t0, summary, stderr: err.slice(0, 500) });
    });
  });
}

async function measure(uri: string, rows: number) {
  const admin = await openSession(uri, { sqlMode: '', variables: { cte_max_recursion_depth: '1000000' } });
  const reg = new SpikeRegistry();
  try {
    const db = await reg.create(admin);
    await admin.query(`CREATE TABLE ${db}.t (id INT PRIMARY KEY, name VARCHAR(40), amount DECIMAL(20,4), at DATETIME(6))`);
    await admin.query(
      `INSERT INTO ${db}.t WITH RECURSIVE seq AS (SELECT 1 AS n UNION ALL SELECT n + 1 FROM seq WHERE n < ?)
       SELECT n, CONCAT('name-', n), n / 7, NOW(6) FROM seq`,
      [rows],
    );
    const start = await getBinlogPosition(admin);
    await admin.query(`UPDATE ${db}.t SET name = 'oops', amount = 0, at = NULL`);
    const end = await getBinlogPosition(admin);
    const result = await runChild(uri, db, start, end, 96);
    return { rows, binlogBytesApprox: start.file === end.file ? end.position - start.position : null, ...result };
  } finally {
    await reg.dropAll(admin);
    await admin.end();
  }
}

for (const { version, uri } of servers) {
  const small = await measure(uri, 1_000);
  const large = await measure(uri, 200_000);
  writeEvidence(`memory-${version}.json`, { server: version, heapCapMiB: 96, reference: small, large }, secretsOf(uri));
  console.log(
    `${version}: 1,000 rows -> exit ${small.exitCode}, maxRSS ${small.summary?.maxRssKiB} KiB; ` +
      `200,000 rows -> exit ${large.exitCode}, emitted ${large.summary?.emitted}, maxRSS ${large.summary?.maxRssKiB} KiB, heap ${large.summary?.heapUsedMiB} MiB, ${large.elapsedMs} ms`,
  );
}
