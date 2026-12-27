import mysql from 'mysql2/promise';
import { toRefusal, secretsOf } from '../safety/redact.js';
import type { Conn } from './types.js';

export interface ConnectionParts {
  host: string;
  port: number;
  user: string;
  password: string;
}

export function parseUri(uri: string): ConnectionParts {
  const u = new URL(uri);
  return {
    host: u.hostname,
    port: Number(u.port || 3306),
    user: decodeURIComponent(u.username),
    password: decodeURIComponent(u.password),
  };
}

export interface SessionSettings {
  timeZone?: string;
  sqlMode?: string;
  /** Extra `SET SESSION` statements: `name = value`. Session scope only. */
  variables?: Record<string, string>;
}

/** A plain (non-replication) connection. Values are returned as strings where it matters. */
export async function openSession(uri: string, s: SessionSettings = {}, parts?: Partial<ConnectionParts> & { allowPublicKeyRetrieval?: boolean }): Promise<Conn> {
  const base = parseUri(uri);
  const secrets = [...secretsOf(uri), ...(parts?.password ? [parts.password] : [])];
  let c: Conn;
  try {
    c = await mysql.createConnection({
      ...base,
      ...parts,
      charset: 'utf8mb4',
      supportBigNumbers: true,
      bigNumberStrings: true,
      dateStrings: true,
      decimalNumbers: false,
      jsonStrings: true,
      multipleStatements: false,
    });
  } catch (err) {
    throw toRefusal(err, secrets);
  }
  try {
    await c.query('SET NAMES utf8mb4');
    await c.query('SET time_zone = ?', [s.timeZone ?? '+00:00']);
    await c.query('SET sql_mode = ?', [s.sqlMode ?? 'STRICT_TRANS_TABLES,NO_ENGINE_SUBSTITUTION']);
    for (const [name, value] of Object.entries(s.variables ?? {})) {
      if (!/^[a-z_]+$/.test(name)) throw new Error(`bad variable name ${name}`);
      await c.query(`SET SESSION ${name} = ${value}`);
    }
  } catch (err) {
    await c.end();
    throw err;
  }
  return c;
}
