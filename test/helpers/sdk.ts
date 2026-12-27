import { randomBytes } from 'node:crypto';
import mysql from 'mysql2/promise';
import { createUndo } from '../../src/index.js';
import type { CreateUndoOptions, Undo } from '../../src/index.js';

export type Admin = mysql.Connection;

export async function connect(uri: string): Promise<Admin> {
  return mysql.createConnection({ uri, charset: 'utf8mb4', supportBigNumbers: true, bigNumberStrings: true, dateStrings: true, multipleStatements: false });
}

export interface Env {
  uri: string;
  admin: Admin;
  db: string;
  /** Uri with the test database as default. */
  dbUri: string;
  undo: (opts?: Partial<CreateUndoOptions>) => Undo;
  /** A Date after a log flush, so older binlog content (other tests, other runs) is outside the window. */
  cleanWindow: () => Promise<Date>;
  serverNowMs: () => Promise<number>;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Runs `fn` with a random database. Always drops it. */
export async function withDb<T>(uri: string, fn: (env: Env) => Promise<T>): Promise<T> {
  const admin = await connect(uri);
  const db = `sdk_${randomBytes(8).toString('hex')}`;
  const opened: Undo[] = [];
  try {
    await admin.query(`CREATE DATABASE ${admin.escapeId(db)}`);
    const dbUri = withDatabase(uri, db);
    const env: Env = {
      uri,
      admin,
      db,
      dbUri,
      undo: (opts = {}) => {
        const u = createUndo({ uri: dbUri, ...opts });
        opened.push(u);
        return u;
      },
      serverNowMs: async () => {
        const [r] = await admin.query<mysql.RowDataPacket[]>('SELECT UNIX_TIMESTAMP(NOW(6)) AS n');
        return Math.round(Number(r[0]?.n) * 1000);
      },
      cleanWindow: async () => {
        await admin.query('FLUSH BINARY LOGS');
        await sleep(1200);
        return new Date(await env.serverNowMs());
      },
    };
    return await fn(env);
  } finally {
    await Promise.all(opened.map((u) => u.close().catch(() => undefined)));
    await admin.query(`DROP DATABASE IF EXISTS ${admin.escapeId(db)}`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
}

export function withDatabase(uri: string, db: string): string {
  const u = new URL(uri);
  u.pathname = `/${encodeURIComponent(db)}`;
  return u.toString();
}

/** Replaces user and password in a URI. */
export function withUser(uri: string, user: string, password: string): string {
  const u = new URL(uri);
  return `mysql://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${u.host}${u.pathname}`;
}

/** Creates a throwaway user with the given grants. Returns its URI and a cleanup function. */
export async function makeUser(
  env: Env,
  grants: string[],
  password = 'Th0w@way:p/ss%#1',
): Promise<{ uri: string; user: string; password: string; drop: () => Promise<void> }> {
  const user = `u_${randomBytes(6).toString('hex')}`;
  await env.admin.query(`CREATE USER ?@'%' IDENTIFIED BY ?`, [user, password]);
  for (const g of grants) await env.admin.query(`GRANT ${g} TO ?@'%'`, [user]);
  return {
    uri: withUser(env.dbUri, user, password),
    user,
    password,
    drop: async () => void (await env.admin.query(`DROP USER IF EXISTS ?@'%'`, [user]).catch(() => undefined)),
  };
}
