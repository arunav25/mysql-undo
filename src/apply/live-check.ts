import type { RowDataPacket } from 'mysql2/promise';
import type { Conn } from '../db/session.js';
import { readPosition, readTable } from '../db/settings.js';
import { TableNotVisibleError } from '../errors.js';
import { MemoryMeter } from '../memory.js';
import { isSafeIdent } from '../plan/ident.js';
import { chooseKey, isCheckable } from '../plan/keys.js';
import { classOf, literalFor, ValueError } from '../plan/literal.js';
import { jsonSkipMessage, jsonSkippedByServer } from '../json/noop.js';
import { scanDdl } from '../plan/scan.js';
import type { Plan } from '../plan/types.js';
import type { TableInfo } from '../types.js';
import { classifyValue, type ColumnDef } from '../values.js';
import type { ApplyReason } from './types.js';

export interface LiveTable {
  schema: string;
  table: string;
  info: TableInfo;
  triggers: string[];
}

const majorMinor = (v: string) => /^(\d+\.\d+)/.exec(v)?.[1] ?? v;
const tname = (t: { schema: string; table: string }) => `${t.schema}.${t.table}`;

/** Tables that have at least one operation. The others are not written, so they are not checked. */
export const planTables = (plan: Plan): Array<{ schema: string; table: string }> => {
  const seen = new Map<string, { schema: string; table: string }>();
  for (const o of plan.operations) seen.set(`${o.schema}.${o.table}`, { schema: o.schema, table: o.table });
  return [...seen.values()].sort((a, b) => tname(a).localeCompare(tname(b)));
};

/** Same server, same version line. server_id alone is weak (clones share it), so the uuid counts too. */
export async function checkServer(check: Conn, plan: Plan): Promise<{ reasons: ApplyReason[]; serverId: number; serverUuid: string }> {
  const [rows] = await check.query<RowDataPacket[]>('SELECT VERSION() AS v, @@server_id AS sid, @@server_uuid AS uuid');
  const v = String(rows[0]?.v);
  const sid = Number(rows[0]?.sid);
  const uuid = String(rows[0]?.uuid);
  const same = uuid === plan.source.serverUuid && sid === plan.source.serverId && majorMinor(v) === majorMinor(plan.source.serverVersion);
  return {
    serverId: sid,
    serverUuid: uuid,
    reasons: same ? [] : [{ code: 'server-mismatch', message: 'This plan was made on another server or version (server_uuid, server_id or version differs).' }],
  };
}

/**
 * Checks every plan table as it is now, and every value of the plan against it. Nothing is trusted from the file:
 * the key, the column set and each value are derived again from the live definition.
 */
export async function checkTables(check: Conn, plan: Plan): Promise<{ reasons: ApplyReason[]; tables: Map<string, LiveTable> }> {
  const reasons: ApplyReason[] = [];
  const tables = new Map<string, LiveTable>();
  for (const t of planTables(plan)) {
    const name = tname(t);
    const src = plan.source.tables.find((x) => x.schema === t.schema && x.table === t.table);
    let now: Awaited<ReturnType<typeof readTable>>;
    try {
      now = await readTable(check, t.schema, t.table);
    } catch (err) {
      if (!(err instanceof TableNotVisibleError)) throw err;
      reasons.push({ code: 'schema-changed', ...t, message: `${name} no longer exists, or is not visible to this user.` });
      continue;
    }
    const info = now.info;
    const refuse = (code: ApplyReason['code'], message: string) => reasons.push({ code, ...t, message });
    if (![t.schema, t.table, ...info.columns.map((c) => c.name)].every(isSafeIdent)) {
      refuse('invalid-plan', `${name}: a name holds a control character or invalid text.`);
      continue;
    }
    if (info.engine.toLowerCase() !== 'innodb') {
      refuse('non-transactional-table', `${name} uses ${info.engine || 'an unknown engine'}; only InnoDB is supported.`);
      continue;
    }
    if (!src?.fingerprint || src.fingerprint !== info.fingerprint) {
      refuse('schema-changed', `${name} changed since the plan was made (its definition differs).`);
      continue;
    }
    const key = chooseKey(info);
    if (!key) {
      refuse('no-usable-key', `${name} has no primary or unique NOT NULL key.`);
      continue;
    }
    if (!src.keyColumns || key.columns.length !== src.keyColumns.length || !key.columns.every((c) => src.keyColumns?.includes(c))) {
      refuse('key-mismatch', `${name}: the plan's key (${(src.keyColumns ?? []).join(', ')}) is not the table's key (${key.columns.join(', ')}).`);
      continue;
    }
    const writes = plan.operations.some((o) => o.schema === t.schema && o.table === t.table && o.target);
    const bad = (info.uniqueKeys ?? []).filter((k) => !isCheckable(k));
    if (writes && bad.length > 0) {
      refuse('unprovable-unique-index', `${name} index ${bad.map((k) => k.name).join(', ')} is a prefix or functional unique index; a collision cannot be ruled out.`);
      continue;
    }
    const live = info.columns.filter((c) => !c.generated);
    const defByName = new Map<string, ColumnDef>(now.defs.map((d) => [d.name, d]));
    let ok = true;
    for (const op of plan.operations.filter((o) => o.schema === t.schema && o.table === t.table)) {
      for (const image of [op.target, op.expect]) {
        if (!image) continue;
        // Images hold every column, generated ones too. Generated columns are never written or compared.
        const names = Object.keys(image);
        if (names.length !== info.columns.length || !info.columns.every((c) => Object.hasOwn(image, c.name))) {
          refuse('column-mismatch', `${name}: the plan's columns do not match the table.`);
          ok = false;
          break;
        }
        for (const col of live) {
          const v = image[col.name] ?? null;
          try {
            if (v !== null && classOf(col) === 'unsupported') throw new ValueError(`${col.name}: type ${col.dataType} is not supported`);
            literalFor(col, v);
          } catch (err) {
            if (!(err instanceof ValueError)) throw err;
            refuse('unsupported-value', `${name}.${col.name}: the value cannot be written exactly.`);
            ok = false;
            break;
          }
          const why = classifyValue(defByName.get(col.name) as ColumnDef, v);
          if (why) {
            refuse('unproven-column', `${name}.${col.name}: not proven exact (${why}). Preview only.`);
            ok = false;
            break;
          }
        }
        if (!ok) break;
      }
      if (!ok) break;
      const skipped = op.kind === 'update' && op.target && op.expect ? jsonSkippedByServer(info.columns, op.expect, op.target) : [];
      if (skipped.length > 0) {
        refuse('unsupported-value', jsonSkipMessage(name, skipped));
        ok = false;
        break;
      }
    }
    if (ok) tables.set(name, { ...t, info, triggers: now.triggers });
  }
  return { reasons, tables };
}

/** Under the locks: the definition is the same, and the binlog shows no DDL from where plan() scanned until now. */
export async function checkSchemaUnderLock(check: Conn, plan: Plan, tables: ReadonlyMap<string, LiveTable>, maxMemoryBytes: number): Promise<ApplyReason[]> {
  const reasons: ApplyReason[] = [];
  for (const live of tables.values()) {
    const name = tname(live);
    const src = plan.source.tables.find((x) => x.schema === live.schema && x.table === live.table);
    let fp: string | undefined;
    try {
      fp = (await readTable(check, live.schema, live.table)).info.fingerprint;
    } catch (err) {
      if (!(err instanceof TableNotVisibleError)) throw err;
    }
    if (!fp || fp !== src?.fingerprint) reasons.push({ code: 'schema-changed', schema: live.schema, table: live.table, message: `${name} changed while apply took its locks (DDL).` });
  }
  if (reasons.length > 0) return reasons;
  const from = plan.source.scannedUntil;
  const to = await readPosition(check);
  for (const live of tables.values()) {
    const name = tname(live);
    if (!from) {
      reasons.push({ code: 'schema-unproven', schema: live.schema, table: live.table, message: `Cannot prove ${name} is unchanged: the plan has no scan position.` });
      continue;
    }
    const ev = await scanDdl(check, live, from, to, new MemoryMeter(maxMemoryBytes));
    if (ev.kind === 'ddl') reasons.push({ code: 'schema-changed', schema: live.schema, table: live.table, message: `${name} was changed by DDL after the plan (binlog ${ev.at.join(', ')}), checked after the metadata locks were taken.` });
    else if (ev.kind === 'unproven') reasons.push({ code: 'schema-unproven', schema: live.schema, table: live.table, message: `Cannot prove ${name} is unchanged since the plan: ${ev.reason}.` });
  }
  return reasons;
}
