// Child entry point for the exit, credential and memory checks. Not part of the package.
// The URI comes only from SPIKE_DATABASE_URL, never from argv.
// Exit codes: 0 ok, 1 unexpected error, 2 refusal, 3 timeout.
import { createHash } from 'node:crypto';
import { redact, secretsOf } from '../safety/redact.js';
import { scanRange } from '../reader/zongji-reader.js';
import { ReaderRefusal, type DecodeProfile } from '../reader/types.js';

function arg(name: string): string {
  const i = process.argv.indexOf(`--${name}`);
  const v = i >= 0 ? process.argv[i + 1] : undefined;
  if (v === undefined) throw new Error(`missing --${name}`);
  return v;
}

const uri = process.env.SPIKE_DATABASE_URL ?? '';
let secrets: string[] = [];
try {
  secrets = secretsOf(uri);
} catch {
  // An unparsable URI is reported without echoing it.
  console.error('SPIKE_DATABASE_URL is missing or not a URI');
  process.exit(1);
}

try {
  const db = arg('db');
  const hash = createHash('sha256');
  let rows = 0;
  const scan = await scanRange({
    uri,
    start: { file: arg('start-file'), position: Number(arg('start-pos')) },
    end: { file: arg('end-file'), position: Number(arg('end-pos')) },
    profile: (process.argv.includes('--profile') ? arg('profile') : 'strict') as DecodeProfile,
    schemas: new Set([db]),
    timeoutMs: process.argv.includes('--timeout-ms') ? Number(arg('timeout-ms')) : 20_000,
    onChange: (c) => {
      rows += 1;
      hash.update(String(c.before?.id ?? ''));
    },
  });
  const { eventTimestampsMs, ...summary } = scan;
  console.log(
    JSON.stringify({
      ...summary,
      eventsTimed: eventTimestampsMs.length,
      rows,
      idHash: hash.digest('hex').slice(0, 16),
      maxRssKiB: process.resourceUsage().maxRSS,
      heapUsedMiB: Math.round(process.memoryUsage().heapUsed / 1048576),
    }),
  );
  // No process.exit(): a clean exit proves that nothing keeps the event loop alive.
} catch (err) {
  const refusal = err instanceof ReaderRefusal ? err : null;
  console.error(redact(refusal ? refusal.message : String((err as Error)?.message ?? err), secrets));
  process.exitCode = refusal?.code === 'timeout' ? 3 : refusal ? 2 : 1;
}
