// The demo writes to a database, so it may only talk to the throwaway servers of test/helpers/servers.ts.
import { servers } from '../test/helpers/servers.js';

export interface AllowedServer {
  version: '8.0' | '8.4';
  host: string;
  port: number;
  uri: string;
}

export class DemoGuardError extends Error {}

export const ALLOWED: readonly AllowedServer[] = servers.map((s) => {
  const u = new URL(s.uri);
  return { version: s.version, host: u.hostname, port: Number(u.port), uri: s.uri };
});

/** Pure check. It does no DNS lookup and opens no connection. The message never holds the URI. */
export function assertTestServer(uri: string): AllowedServer {
  const refuse = (): never => {
    throw new DemoGuardError('refusing to connect: not one of the throwaway test servers (see test/helpers/servers.ts)');
  };
  let u: URL;
  try {
    u = new URL(uri);
  } catch {
    return refuse();
  }
  if (u.protocol !== 'mysql:' || u.hostname === '' || u.port === '') return refuse();
  if (u.pathname !== '' && u.pathname !== '/') return refuse();
  if (u.search !== '' || u.hash !== '') return refuse();
  const hit = ALLOWED.find((a) => a.host === u.hostname && String(a.port) === u.port);
  return hit ?? refuse();
}
