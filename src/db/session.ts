import mysql from 'mysql2/promise';
import type { ConnectionConfig } from '../args.js';
import { AuthError, ConnectError, PrivilegeError, UndoError } from '../errors.js';
import type { Redactor } from '../redact.js';
import { PLAN_SQL_MODE } from '../plan/render.js';

export type Conn = mysql.Connection;

export interface SessionSettings {
  /** Default READ COMMITTED. */
  isolation?: 'READ COMMITTED' | 'REPEATABLE READ';
  tls: boolean | object | undefined;
  allowPublicKeyRetrieval: boolean;
}

/** Maps a driver error to a typed error with redacted text. Every driver call in src/db goes through it. */
export function mapDriverError(err: unknown, redactor: Redactor, config: ConnectionConfig): UndoError {
  if (err instanceof UndoError) return err;
  const e = err as { errno?: number; code?: string; message?: string };
  const clean = redactor.sanitize(err);
  if (e.errno === 1045 || e.code === 'ER_ACCESS_DENIED_ERROR') {
    return new AuthError(`Access denied for user ${redactor.redact(config.user)}`, 'Check the user name and the password', clean);
  }
  if (e.errno === 1044 || e.errno === 1142 || e.errno === 1143) {
    // "INSERT command denied to user ..." names the missing grant. Anything else is a read problem.
    const m = /^(\w+) command denied/.exec(String(e.message));
    return new PrivilegeError(m?.[1]?.toUpperCase() ?? 'SELECT');
  }
  if (/RSA public key|public key retrieval|secure connection/i.test(String(e.message))) {
    return new AuthError(
      `Access denied for user ${redactor.redact(config.user)}: the server needs a secure connection for its password plugin`,
      'Use `tls`, or `allowPublicKeyRetrieval: true` on a trusted network',
      clean,
    );
  }
  if (e.code === 'ECONNREFUSED' || e.code === 'ENOTFOUND' || e.code === 'ETIMEDOUT' || e.code === 'ECONNRESET' || e.code === 'EAI_AGAIN') {
    return new ConnectError(`Could not connect to ${config.host}:${config.port}`, clean);
  }
  return redactor.wrap(err);
}

async function connectRaw(config: ConnectionConfig, settings: Pick<SessionSettings, 'tls' | 'allowPublicKeyRetrieval'>, redactor: Redactor): Promise<Conn> {
  try {
    return await mysql.createConnection({
      host: config.host,
      port: config.port,
      user: config.user,
      password: config.password,
      ...(config.database ? { database: config.database } : {}),
      charset: 'utf8mb4',
      supportBigNumbers: true,
      bigNumberStrings: true,
      dateStrings: true,
      decimalNumbers: false,
      jsonStrings: true,
      multipleStatements: false,
      connectTimeout: 15_000,
      ...(settings.tls ? { ssl: settings.tls === true ? {} : settings.tls } : {}),
      ...(settings.allowPublicKeyRetrieval ? { allowPublicKeyRetrieval: true } : {}),
    } as never);
  } catch (err) {
    throw mapDriverError(err, redactor, config);
  }
}

/**
 * A plain connection for SELECT and SHOW. Session settings only: nothing that persists, nothing that writes.
 */
export async function openSession(
  config: ConnectionConfig,
  settings: SessionSettings,
  redactor: Redactor,
): Promise<Conn> {
  const c = await connectRaw(config, settings, redactor);
  try {
    await c.query("SET SESSION time_zone = '+00:00'");
    await c.query(`SET SESSION TRANSACTION ISOLATION LEVEL ${settings.isolation ?? 'READ COMMITTED'}`);
  } catch (err) {
    await closeQuietly(c);
    throw mapDriverError(err, redactor, config);
  }
  return c;
}

/** Session variables of the write session, as `SET SESSION` assignments and the value the server must report back. */
export const WRITE_SESSION_SETTINGS = { sql_mode: PLAN_SQL_MODE, time_zone: '+00:00' } as const;

/**
 * The connection `apply` writes through. The only writer in the package: it is opened from src/apply and nowhere else.
 * Everything is session-scoped. Isolation is REPEATABLE READ because READ COMMITTED takes no gap locks, so an absent key would not stay free.
 * The settings are read back, and any difference stops apply before it runs a statement.
 */
export async function openWriteSession(
  config: ConnectionConfig,
  settings: Pick<SessionSettings, 'tls' | 'allowPublicKeyRetrieval'>,
  redactor: Redactor,
  lockWaitSeconds: number,
): Promise<Conn> {
  const c = await connectRaw(config, settings, redactor);
  try {
    await c.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
    await c.query('SET NAMES utf8mb4');
    await c.query(`SET SESSION sql_mode = '${WRITE_SESSION_SETTINGS.sql_mode}'`);
    await c.query(`SET SESSION time_zone = '${WRITE_SESSION_SETTINGS.time_zone}'`);
    await c.query('SET SESSION foreign_key_checks = 1, unique_checks = 1, sql_safe_updates = 0, autocommit = 0');
    await c.query(`SET SESSION innodb_lock_wait_timeout = ${lockWaitSeconds}, lock_wait_timeout = ${lockWaitSeconds}`);
    const [rows] = await c.query<import('mysql2/promise').RowDataPacket[]>(
      `SELECT @@session.sql_mode AS m, @@session.time_zone AS tz, @@session.foreign_key_checks AS fk, @@session.unique_checks AS uc,
              @@session.autocommit AS ac, @@session.transaction_isolation AS iso, @@session.character_set_client AS cs, @@session.character_set_connection AS cc`,
    );
    const r = rows[0];
    const modes = String(r?.m).split(',').sort().join(',');
    const ok =
      modes === WRITE_SESSION_SETTINGS.sql_mode.split(',').sort().join(',') &&
      r?.tz === WRITE_SESSION_SETTINGS.time_zone && Number(r.fk) === 1 && Number(r.uc) === 1 && Number(r.ac) === 0 &&
      r.iso === 'REPEATABLE-READ' && r.cs === 'utf8mb4' && r.cc === 'utf8mb4';
    if (!ok) throw new SessionSettingsError();
    return c;
  } catch (err) {
    c.destroy();
    throw err instanceof SessionSettingsError ? err : mapDriverError(err, redactor, config);
  }
}

/** The server did not accept a session setting that apply depends on. */
export class SessionSettingsError extends Error {
  constructor() {
    super('The write session did not accept sql_mode, time_zone, isolation or character set; refusing.');
  }
}

/**
 * Makes `destroy()` final. In mysql2, `destroy()` only half-closes the socket (`stream.end()`) and sets a flag that stops the driver
 * from telling a pending query about the close. On a network that went silent, or against a server that is still running a statement,
 * a pending `query()` then never settles. This wrapper does three things: `destroy()` destroys the socket, every pending and later
 * `query()` of this connection rejects with a fatal `PROTOCOL_CONNECTION_LOST` error, and nothing waits for the peer.
 */
export function abortable(c: Conn): Conn {
  let kill!: (e: Error) => void;
  const dead = new Promise<never>((_, reject) => {
    kill = reject;
  });
  dead.catch(() => undefined);
  const query = c.query.bind(c) as (...a: unknown[]) => Promise<unknown>;
  const destroy = c.destroy.bind(c);
  (c as { query: unknown }).query = (...a: unknown[]) => Promise.race([query(...a), dead]);
  c.destroy = () => {
    kill(Object.assign(new Error('Connection lost: the connection was closed by the client.'), { code: 'PROTOCOL_CONNECTION_LOST', fatal: true }));
    try {
      destroy();
    } finally {
      (c as unknown as { connection?: { stream?: { destroy(): void } } }).connection?.stream?.destroy();
    }
  };
  return c;
}

export async function closeQuietly(c: Conn | undefined): Promise<void> {
  if (!c) return;
  let timer: NodeJS.Timeout | undefined;
  try {
    // QUIT waits for the server. Do not wait for a network that is silent.
    await Promise.race([
      c.end(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('close timed out')), 5_000);
      }),
    ]);
  } catch {
    c.destroy();
  } finally {
    clearTimeout(timer);
  }
}
