import { randomInt } from 'node:crypto';
import { checkMemoryOption, DEFAULT_TIMEOUT_MS, parseSince, parseTable, parseUri, type ConnectionConfig } from './args.js';
import {
  ArgumentError,
  BinlogDisabledError,
  BinlogFormatError,
  ClosedError,
  PrivilegeError,
  ReaderError,
  RowImageError,
  SchemaChangedError,
  StatementFormatError,
  TableNotVisibleError,
  TimeoutError,
  UndoError,
} from './errors.js';
import { assertInnoDb, firstEventEnd, listLogs, readPosition, readDoctorSettings, readServerClockMs, readSettings, readStopsClean, readTable, stopsAreClean, replicaIds, tableVisible, type DoctorSettings, type ServerSettings } from './db/settings.js';
import { abortable, closeQuietly, mapDriverError, openSession, openWriteSession, type Conn } from './db/session.js';
import { checkPlanOnly, runApply } from './apply/apply.js';
import { runDoctor } from './doctor/doctor.js';
import { APPLY_LOCK_WAIT_S, type ApplyHooks, type ApplyOptions, type ApplyResult } from './apply/types.js';
import { byBinlogOrder, DEFAULT_MAX_TABLES, MAX_MAX_TABLES, refusalOf, unionTables, withholdRefused } from './find/all-tables.js';
import { TransactionGrouper, type RawTransaction } from './group/transactions.js';
import { buildPlan, checkFindResult, finishPlan, type PlanHooks } from './plan/plan.js';
import { MemoryMeter } from './memory.js';
import { ZongjiReader } from './reader/zongji-reader.js';
import type { BinlogReader } from './reader/types.js';
import { Redactor } from './redact.js';
import type { AppliablePlan, BinlogPosition, CreateUndoOptions, DoctorResult, FindOptions, FindResult, PlanCheck, Plan, RefusedTable, RowChange, TableInfo, Transaction, Undo, UnprovenColumn } from './types.js';
import { classifyValue, normalizeValue, type ColumnDef } from './values.js';
import { indexScan, fileIndex, fmtPos } from './window/index-scan.js';

/** Test hooks. Not part of the public API. */
export interface UndoHooks extends PlanHooks {
  readSettings?: (c: Conn) => Promise<ServerSettings>;
  readDoctorSettings?: (c: Conn) => Promise<DoctorSettings>;
  /** Called after the end position is recorded, before anything else is read. */
  onEndPosition?: (end: BinlogPosition) => Promise<void>;
  /** Narrows the list of retained logs, to simulate purged ones. */
  retainedLogs?: (logs: string[]) => string[];
  apply?: ApplyHooks;
  makeReader?: (config: ConnectionConfig, redactor: Redactor) => BinlogReader;
}

export function createUndo(options: CreateUndoOptions): Undo {
  return createUndoWithHooks(options, {});
}

export function createUndoWithHooks(options: CreateUndoOptions, hooks: UndoHooks): Undo {
  return new UndoImpl(options, hooks);
}

interface Prep {
  reader: BinlogReader;
  end: BinlogPosition;
  serverNow: number;
  label: string;
  cutoff: number;
  start: BinlogPosition;
  files: string[];
  complete: boolean;
  oldestStart: number;
  stopsClean: boolean;
  ctl: () => { signal: AbortSignal; timeoutMs: number; serverId: number };
}

interface Scanned {
  built: Array<{ tx: Transaction; bytes: number }>;
  tables: TableInfo[];
  warnings: string[];
}

interface Active {
  abort: AbortController;
  sessions: Set<Conn>;
  done: Promise<unknown>;
}

class UndoImpl implements Undo {
  readonly #config: ConnectionConfig;
  readonly #redactor: Redactor;
  readonly #maxMemoryBytes: number;
  readonly #timeoutMs: number;
  readonly #tls: CreateUndoOptions['tls'];
  readonly #allowPublicKeyRetrieval: boolean;
  readonly #hooks: UndoHooks;
  readonly #active = new Set<Active>();
  #closing: Promise<void> | null = null;

  constructor(options: CreateUndoOptions, hooks: UndoHooks) {
    if (typeof options?.uri !== 'string') throw new ArgumentError('uri must be a string');
    this.#config = parseUri(options.uri);
    this.#redactor = new Redactor(options.uri);
    this.#maxMemoryBytes = checkMemoryOption(options.maxMemoryBytes);
    this.#timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(this.#timeoutMs) || this.#timeoutMs <= 0) throw new ArgumentError('timeoutMs must be a positive integer');
    this.#tls = options.tls;
    this.#allowPublicKeyRetrieval = options.allowPublicKeyRetrieval ?? false;
    this.#hooks = hooks;
  }

  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return 'Undo {}';
  }

  async find(options: FindOptions): Promise<FindResult> {
    if (this.#closing) throw new ClosedError();
    // Validate `since` before any I/O. The real cutoff is computed from the server clock later.
    if (options?.table === undefined) {
      const schema = this.#config.database;
      if (!schema) throw new ArgumentError('no table given and the uri has no database', 'Use "schema.table", or put a database in the URL');
      const maxTables = options.maxTables ?? DEFAULT_MAX_TABLES;
      if (!Number.isInteger(maxTables) || maxTables < 1 || maxTables > MAX_MAX_TABLES) throw new ArgumentError(`maxTables must be an integer from 1 to ${MAX_MAX_TABLES}`);
      parseSince(options.since, Date.now() + 86_400_000);
      return this.#guarded('find', (active, timedOut) => this.#runAll(active, schema, options.since, maxTables, timedOut));
    }
    const target = parseTable(options.table);
    const schema = target.schema ?? this.#config.database;
    if (!schema) throw new ArgumentError('table has no schema and the uri has no database', 'Use "schema.table"');
    parseSince(options.since, Date.now() + 86_400_000);

    return this.#guarded('find', (active, timedOut) => this.#run(active, { schema, table: target.table }, options.since, timedOut));
  }

  async plan(changes: FindResult): Promise<AppliablePlan> {
    if (this.#closing) throw new ClosedError();
    checkFindResult(changes);
    return this.#guarded('plan', async (active) => {
      const c = await this.#open(active, 'REPEATABLE READ');
      try {
        const meter = new MemoryMeter(this.#maxMemoryBytes, 'Select fewer transactions, or raise maxMemoryBytes');
        const built = await buildPlan({ c, meter, hooks: this.#hooks, signal: active.abort.signal }, changes);
        // A copy, so `apply` can be attached (the built plan is frozen). Not enumerable: serializePlan and JSON never see it.
        const plan = { ...built } as Plan;
        Object.defineProperty(plan, 'apply', { enumerable: false, value: (options?: ApplyOptions) => this.apply(plan, options) });
        return finishPlan(plan) as AppliablePlan;
      } finally {
        active.sessions.delete(c);
        await closeQuietly(c);
      }
    });
  }

  async doctor(): Promise<DoctorResult> {
    if (this.#closing) throw new ClosedError();
    return this.#guarded('doctor', async (active) => {
      const c = await this.#open(active);
      try {
        return await runDoctor(c, {
          ...(this.#hooks.readSettings ? { readSettings: this.#hooks.readSettings } : {}),
          readDoctorSettings: this.#hooks.readDoctorSettings ?? readDoctorSettings,
          schema: this.#config.database,
        });
      } finally {
        active.sessions.delete(c);
        await closeQuietly(c);
      }
    });
  }

  async checkPlan(plan: Plan): Promise<PlanCheck> {
    if (this.#closing) throw new ClosedError();
    return this.#guarded('checkPlan', (active) =>
      checkPlanOnly(
        { maxMemoryBytes: this.#maxMemoryBytes, hooks: this.#hooks.apply ?? {} },
        () => this.#open(active),
        async (c) => {
          active.sessions.delete(c);
          await closeQuietly(c);
        },
        plan,
      ),
    );
  }

  async apply(plan: Plan, options: ApplyOptions = {}): Promise<ApplyResult> {
    if (this.#closing) throw new ClosedError();
    const timeoutMs = options?.timeoutMs ?? this.#timeoutMs;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) throw new ArgumentError('timeoutMs must be a positive integer');
    const active: Active = { abort: new AbortController(), sessions: new Set(), done: Promise.resolve() };
    this.#active.add(active);
    let deadline = false;
    let timer: NodeJS.Timeout | undefined = setTimeout(() => {
      deadline = true;
      active.abort.abort();
      for (const s of active.sessions) s.destroy();
    }, timeoutMs);
    const track = async (open: () => Promise<Conn>): Promise<Conn> => {
      const c = abortable(await open());
      active.sessions.add(c);
      if (active.abort.signal.aborted) {
        c.destroy();
        throw new ClosedError();
      }
      return c;
    };
    const tls = { tls: this.#tls, allowPublicKeyRetrieval: this.#allowPublicKeyRetrieval };
    const running = runApply(
      {
        config: this.#config,
        redactor: this.#redactor,
        maxMemoryBytes: this.#maxMemoryBytes,
        hooks: this.#hooks.apply ?? {},
        openCheck: () => track(() => openSession(this.#config, tls, this.#redactor)),
        openWrite: () => track(() => openWriteSession(this.#config, tls, this.#redactor, APPLY_LOCK_WAIT_S)),
        release: async (c) => {
          active.sessions.delete(c);
          await closeQuietly(c);
        },
        deadlineHit: () => deadline,
        closing: () => this.#closing !== null,
        markCommit: () => {
          clearTimeout(timer);
          timer = undefined;
        },
      },
      plan,
      options ?? {},
    );
    active.done = running.catch(() => undefined);
    try {
      return await running;
    } catch (err) {
      throw err instanceof UndoError ? err : mapDriverError(err, this.#redactor, this.#config);
    } finally {
      clearTimeout(timer);
      this.#active.delete(active);
    }
  }

  async #guarded<T>(op: 'find' | 'plan' | 'doctor' | 'checkPlan', run: (active: Active, timedOut: () => boolean) => Promise<T>): Promise<T> {
    const active: Active = { abort: new AbortController(), sessions: new Set(), done: Promise.resolve() };
    this.#active.add(active);
    let timedOut = false;
    const timer = setTimeout(() => {
      timedOut = true;
      active.abort.abort();
      for (const s of active.sessions) s.destroy();
    }, this.#timeoutMs);
    const running = run(active, () => timedOut);
    active.done = running.catch(() => undefined);
    try {
      const result = await running;
      if (this.#closing) throw new ClosedError();
      return result;
    } catch (err) {
      if (timedOut) throw new TimeoutError(this.#timeoutMs, op);
      if (active.abort.signal.aborted && this.#closing) throw new ClosedError();
      throw err instanceof UndoError ? err : mapDriverError(err, this.#redactor, this.#config);
    } finally {
      clearTimeout(timer);
      this.#active.delete(active);
    }
  }

  async close(): Promise<void> {
    this.#closing ??= (async () => {
      const running = [...this.#active];
      for (const a of running) {
        a.abort.abort();
        for (const s of a.sessions) s.destroy();
      }
      await Promise.all(running.map((a) => a.done));
    })();
    return this.#closing;
  }

  async #open(active: Active, isolation?: 'REPEATABLE READ'): Promise<Conn> {
    const c = await openSession(this.#config, { tls: this.#tls, allowPublicKeyRetrieval: this.#allowPublicKeyRetrieval, ...(isolation ? { isolation } : {}) }, this.#redactor);
    active.sessions.add(c);
    if (active.abort.signal.aborted) {
      c.destroy();
      throw new ClosedError();
    }
    return c;
  }

  /** One read session for a whole find(). Settings, end position, logs and the window start are read once. */
  async #prepare(c: Conn, active: Active, since: string | Date, startedAt: number, pre?: { schema: string; table: string }): Promise<Prep> {
    const remaining = () => Math.max(1000, this.#timeoutMs - (Date.now() - startedAt));
    const reader = this.#hooks.makeReader?.(this.#config, this.#redactor) ??
      new ZongjiReader(this.#config, { tls: this.#tls ?? undefined, allowPublicKeyRetrieval: this.#allowPublicKeyRetrieval }, this.#redactor);
    // 1. Pre-flight. Only SELECT and SHOW.
    const settings = await (this.#hooks.readSettings ?? readSettings)(c);
    if (!settings.logBin) throw new BinlogDisabledError();
    if (settings.binlogFormat.toUpperCase() !== 'ROW') throw new BinlogFormatError(settings.binlogFormat);
    if (settings.binlogRowImage.toUpperCase() !== 'FULL') {
      throw new RowImageError(`binlog_row_image is ${settings.binlogRowImage}; mysql-undo needs FULL`);
    }

    // 2. The end position comes first. Nothing after it is read.
    const end = await readPosition(c);
    await this.#hooks.onEndPosition?.(end);
    const serverNow = await readServerClockMs(c);
    const logs = (this.#hooks.retainedLogs ?? ((l: string[]) => l))(await listLogs(c)).filter((f) => fileIndex(f) <= fileIndex(end.file));
    if (logs.length === 0) throw new BinlogDisabledError();
    await firstEventEnd(c, logs[0] as string); // REPLICATION SLAVE probe

    if (pre) {
      if (!(await tableVisible(c, pre.schema, pre.table))) throw new TableNotVisibleError(pre.schema, pre.table);
      assertInnoDb((await readTable(c, pre.schema, pre.table)).info);
    }

    const serverId = await this.#pickServerId(c, settings);
    const ctl = () => ({ signal: active.abort.signal, timeoutMs: remaining(), serverId });

    // 3. Window and start file. The cutoff is widened by one second: event times are whole seconds.
    const { cutoffMs, label } = parseSince(since, serverNow);
    const cutoff = cutoffMs - 1000;
    let startFile = logs[0] as string;
    let complete = false;
    let oldestStart = 0;
    for (let i = logs.length - 1; i >= 0; i--) {
      const f = logs[i] as string;
      const t = await reader.probeFileStart(f, await firstEventEnd(c, f), ctl());
      oldestStart = t;
      if (t <= cutoff) {
        startFile = f;
        complete = true;
        break;
      }
      startFile = f;
    }
    const start: BinlogPosition = { file: startFile, position: 4 };
    const files = logs.filter((f) => fileIndex(f) >= fileIndex(startFile));
    const stopsClean = settings.binlogErrorAction === undefined ? await readStopsClean(c) : stopsAreClean(settings.binlogErrorAction);
    return { reader, end, serverNow, label, cutoff, start, files, complete, oldestStart, stopsClean, ctl };
  }

  /** The window of one table: phases 1 and 2, definitions, DDL checks. Throws a typed error when the table cannot be proven safe. */
  async #scanTable(c: Conn, p: Prep, target: { schema: string; table: string }, meter: MemoryMeter): Promise<Scanned> {
    const warnings: string[] = [];
    const fq = `${target.schema}.${target.table}`;
    const { reader, end, cutoff, start, files, stopsClean, ctl } = p;

    // 4. Phase 1: index scan, then phase 2: decode.
    const index = await indexScan(c, files, end, target, meter, { refuseCompression: true, stopsClean });
    warnings.push(...index.warnings);
    const grouper = new TransactionGrouper(meter, target, cutoff);
    try {
      await reader.stream({ start, end, schemas: index.schemas, skippable: index.skippable }, (e) => grouper.push(e), ctl());
    } catch (err) {
      const sightings = index.sightings.filter((s) => s.kind === 'ddl');
      const text = String((err as Error)?.message ?? '');
      if (err instanceof ReaderError && sightings.length > 0 && /columns|permissions|metadata/i.test(text)) {
        throw new SchemaChangedError(fq, sightings.map((s) => fmtPos(s.at)));
      }
      if (err instanceof ReaderError && /Insufficient permissions/i.test(text)) throw new TableNotVisibleError(target.schema, target.table);
      throw err;
    }
    grouper.finish(end);
    const dated = index.sightings.filter((s) => (grouper.statementTimes.get(fmtPos(s.at)) ?? Number.POSITIVE_INFINITY) >= cutoff);
    const dml = dated.find((s) => s.kind === 'dml');
    if (dml) throw new StatementFormatError(fmtPos(dml.at));
    if (dated.length > 0) throw new SchemaChangedError(fq, dated.map((s) => fmtPos(s.at)));

    // 5. Table definitions, as of now. Trusted only after the epilogue below.
    const tableKeys = new Map<string, { schema: string; table: string }>();
    for (const t of grouper.kept) for (const ch of t.changes) tableKeys.set(`${ch.schema}.${ch.table}`, { schema: ch.schema, table: ch.table });
    const defs = new Map<string, { defs: ColumnDef[]; triggers: string[]; cascades: string[]; info: TableInfo }>();
    for (const [key, t] of tableKeys) {
      const r = await readTable(c, t.schema, t.table);
      assertInnoDb(r.info);
      defs.set(key, r);
    }

    // 5b. Rows of other tables in kept transactions are named from today's definitions, so DDL on them in the window also refuses.
    for (const [key, t] of tableKeys) {
      if (key.toLowerCase() === fq.toLowerCase()) continue;
      const scan = await indexScan(c, files, end, t, meter, { refuseCompression: false, ddlOnly: true, stopsClean });
      const ddl = scan.sightings.filter((s) => s.kind === 'ddl' && (grouper.statementTimes.get(fmtPos(s.at)) ?? Number.POSITIVE_INFINITY) >= cutoff);
      if (ddl.length > 0) throw new SchemaChangedError(key, ddl.map((s) => fmtPos(s.at)));
    }

    // 6. Epilogue: DDL between the end position and now would make the definitions untrustworthy.
    const after = await readPosition(c);
    if (fmtPos(after) !== fmtPos(end)) {
      const epiFiles = (await listLogs(c)).filter((f) => fileIndex(f) >= fileIndex(end.file) && fileIndex(f) <= fileIndex(after.file));
      for (const [key, t] of tableKeys) {
        const epi = await indexScan(c, epiFiles, after, t, new MemoryMeter(this.#maxMemoryBytes), { refuseCompression: false, from: end.position, stopsClean });
        const ddl = epi.sightings.filter((s) => s.kind === 'ddl');
        if (ddl.length > 0) throw new SchemaChangedError(key, ddl.map((s) => fmtPos(s.at)), 'was changed by DDL while find() ran');
      }
    }

    const built = grouper.kept.map((t) => ({ tx: this.#build(t, defs), bytes: t.bytes }));
    for (const [key, d] of defs) {
      if (d.triggers.length + d.cascades.length > 0) {
        warnings.push(`${key} has triggers or cascading foreign keys; their row changes may be missing from the log`);
      }
    }
    const unprovenSeen = new Set<string>();
    for (const { tx } of built) {
      for (const u of tx.unproven) {
        const k = `${u.schema}.${u.table}.${u.column}: ${u.reason}`;
        if (!unprovenSeen.has(k)) {
          unprovenSeen.add(k);
          warnings.push(`${k}; apply will refuse these columns`);
        }
      }
    }
    return { built, tables: [...defs.values()].map((d) => d.info), warnings };
  }

  #result(p: Prep, transactions: Transaction[], tables: TableInfo[], warnings: string[]): FindResult {
    if (!p.complete) warnings.push('The window starts before the oldest retained binary log. Older changes may exist.');
    return {
      transactions,
      complete: p.complete,
      ...(p.complete ? {} : { incompleteReason: 'window-starts-before-oldest-log' as const, oldestLogStartedAt: new Date(p.oldestStart).toISOString() }),
      window: {
        since: p.label,
        cutoff: new Date(p.cutoff).toISOString(),
        start: p.start,
        end: p.end,
        serverTime: new Date(p.serverNow).toISOString(),
      },
      tables,
      warnings,
    };
  }

  async #run(
    active: Active,
    target: { schema: string; table: string },
    since: string | Date,
    timedOut: () => boolean,
  ): Promise<FindResult> {
    const startedAt = Date.now();
    const meter = new MemoryMeter(this.#maxMemoryBytes);
    const c = await this.#open(active);
    try {
      const prep = await this.#prepare(c, active, since, startedAt, target);
      const s = await this.#scanTable(c, prep, target, meter);
      return this.#result(prep, s.built.map((b) => b.tx), s.tables, s.warnings);
    } catch (err) {
      if (timedOut()) throw new TimeoutError(this.#timeoutMs);
      throw err instanceof UndoError ? err : mapDriverError(err, this.#redactor, this.#config);
    } finally {
      active.sessions.delete(c);
      await closeQuietly(c);
    }
  }

  /**
   * Every table of `schema` that has row events in the range. Discovery names the tables, then each one goes through
   * the same per-table pipeline as a single-table find. A table that fails a check is reported in `refusedTables`.
   */
  async #runAll(active: Active, schema: string, since: string | Date, maxTables: number, timedOut: () => boolean): Promise<FindResult> {
    const startedAt = Date.now();
    const meter = new MemoryMeter(this.#maxMemoryBytes);
    const c = await this.#open(active);
    try {
      const prep = await this.#prepare(c, active, since, startedAt);
      const discovered = new Set<string>();
      const discovery = await indexScan(c, prep.files, prep.end, { schema, table: '' }, meter, { refuseCompression: true, ddlOnly: true, discover: discovered, stopsClean: prep.stopsClean });
      // Statement-format DML names no table in the log. Without a time per event it cannot be dated, so the whole call refuses.
      const stmt = discovery.sightings.find((s) => s.kind === 'dml');
      if (stmt) throw new StatementFormatError(fmtPos(stmt.at));
      if (discovered.size > maxTables) {
        throw new ArgumentError(`${discovered.size} tables have row events in the range; the limit is ${maxTables}`, 'Use --table to name one table, or a narrower window');
      }
      const merged = new Map<string, Transaction>();
      const infos: TableInfo[][] = [];
      const warnings: string[] = [];
      const refused: RefusedTable[] = [];
      for (const table of [...discovered].sort()) {
        try {
          const s = await this.#scanTable(c, prep, { schema, table }, meter);
          for (const b of s.built) {
            if (merged.has(b.tx.id)) meter.release(b.bytes);
            else merged.set(b.tx.id, b.tx);
          }
          infos.push(s.tables);
          for (const w of s.warnings) if (!warnings.includes(w)) warnings.push(w);
        } catch (err) {
          const r = refusalOf(schema, table, err);
          if (!r) throw err;
          refused.push(r);
        }
      }
      const transactions = withholdRefused([...merged.values()].sort(byBinlogOrder), refused);
      return { ...this.#result(prep, transactions, unionTables(infos), warnings), refusedTables: refused };
    } catch (err) {
      if (timedOut()) throw new TimeoutError(this.#timeoutMs);
      throw err instanceof UndoError ? err : mapDriverError(err, this.#redactor, this.#config);
    } finally {
      active.sessions.delete(c);
      await closeQuietly(c);
    }
  }

  async #pickServerId(c: Conn, settings: ServerSettings): Promise<number> {
    let taken: Set<number>;
    try {
      taken = await replicaIds(c);
    } catch (err) {
      if ((err as { errno?: number }).errno === 1227) throw new PrivilegeError('REPLICATION SLAVE');
      throw new ReaderError('Could not check for a replica with this server_id; not starting');
    }
    for (;;) {
      const id = randomInt(1_000_000_000, 4_000_000_000);
      if (id !== settings.serverId && !taken.has(id)) return id;
    }
  }

  #build(t: RawTransaction, defs: Map<string, { defs: ColumnDef[]; info: TableInfo }>): Transaction {
    const counts = new Map<string, Transaction['counts'][number]>();
    const unproven = new Map<string, UnprovenColumn>();
    const changes: RowChange[] = [];
    for (const ch of t.changes) {
      const key = `${ch.schema}.${ch.table}`;
      const d = defs.get(key);
      if (!d) throw new ReaderError(`No definition for ${key}`);
      if (d.defs.length !== ch.columns.length) {
        throw new SchemaChangedError(key, [fmtPos(t.end)], `has ${d.defs.length} columns now, but the event has ${ch.columns.length}`);
      }
      const image = (raw: unknown[] | null) => {
        if (!raw) return null;
        const row: Record<string, string | number | Buffer | null> = {};
        raw.forEach((v, i) => {
          const def = d.defs[i] as ColumnDef;
          const reason = classifyValue(def, v);
          if (reason) {
            const colUnproven = d.info.columns[i]?.exactness === 'unproven';
            const uk = `${key}.${def.name}.${reason}`;
            const cur = unproven.get(uk);
            if (cur) cur.rows += 1;
            else unproven.set(uk, { schema: ch.schema, table: ch.table, column: def.name, scope: colUnproven ? 'column' : 'value', reason, rows: 1 });
          }
          row[def.name] = normalizeValue(def, v);
        });
        return row;
      };
      changes.push({ schema: ch.schema, table: ch.table, op: ch.op, before: image(ch.before), after: image(ch.after) });
      const c = counts.get(key) ?? { schema: ch.schema, table: ch.table, insert: 0, update: 0, delete: 0 };
      c[ch.op] += 1;
      counts.set(key, c);
    }
    const tables = [...counts.keys()].map((k) => defs.get(k) as { triggers?: string[]; cascades?: string[] });
    return {
      id: `${t.start.file}:${t.start.position}-${t.end.position}`,
      time: new Date(t.timeMs).toISOString(),
      start: t.start,
      end: t.end,
      counts: [...counts.values()],
      changes,
      unproven: [...unproven.values()],
      sideEffects: {
        triggers: tables.flatMap((x) => x.triggers ?? []),
        cascadingForeignKeys: tables.flatMap((x) => x.cascades ?? []),
      },
      ...(t.rowsQuery ? { clientText: { text: t.rowsQuery, trust: 'untrusted-client-text' as const } } : {}),
    };
  }
}
