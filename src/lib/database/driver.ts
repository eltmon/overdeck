import { createRequire } from 'node:module';

export type SqliteScalar = string | number | bigint | null | Uint8Array;
export type SqliteBindValue = unknown;
export type SqliteBindParams = SqliteBindValue | Record<string, SqliteBindValue>;
export type SqliteRow = Record<string, SqliteScalar>;

export interface SqliteRunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface SqliteStatement {
  run(...params: SqliteBindParams[]): SqliteRunResult;
  get<TRow = SqliteRow>(...params: SqliteBindParams[]): TRow | undefined;
  all<TRow = SqliteRow>(...params: SqliteBindParams[]): TRow[];
  iterate<TRow = SqliteRow>(...params: SqliteBindParams[]): IterableIterator<TRow>;
}

export interface SqliteDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqliteStatement;
  pragma(sql: string, options?: { simple?: boolean }): unknown;
  /**
   * Run `fn` in one transaction. `fn` must not await.
   *
   * The default, 'immediate', takes the write lock before the first read, so a competing
   * writer is waited for (`busy_timeout`). Pass 'deferred' only when `fn` never writes: it
   * reads one snapshot and takes no write lock. A deferred transaction that reads and then
   * writes fails at once with "database is locked" (SQLITE_BUSY_SNAPSHOT) if another
   * connection committed in between, and `busy_timeout` does not apply (PAN-7044).
   *
   * A nested call is a savepoint and keeps the outer mode, so the outer transaction must be
   * 'immediate' when an inner one writes. 'immediate' fails on a `query_only` connection.
   */
  transaction<TArgs extends unknown[], TResult>(fn: (...args: TArgs) => TResult, mode?: 'deferred' | 'immediate'): (...args: TArgs) => TResult;
  loadExtension(path: string): void;
  close(): void;
}

export interface OpenDatabaseOptions {
  allowExtension?: boolean;
  readOnly?: boolean;
}

declare const Bun: unknown;

type RawStatement = {
  run: (...params: unknown[]) => SqliteRunResult;
  get: (...params: unknown[]) => unknown;
  all: (...params: unknown[]) => unknown[];
  iterate: (...params: unknown[]) => IterableIterator<unknown>;
};

type RawDatabase = {
  exec: (sql: string) => void;
  prepare?: (sql: string) => RawStatement;
  query?: (sql: string) => RawStatement;
  enableLoadExtension?: (enabled: boolean) => void;
  loadExtension?: (path: string) => void;
  close: () => void;
};

type EmitWarningArgs = Parameters<typeof process.emitWarning>;

const _require = createRequire(import.meta.url);
const SQLITE_WARNING_FILTER = Symbol.for('overdeck.sqliteWarningFilterInstalled');

function isBunRuntime(): boolean {
  return typeof Bun !== 'undefined';
}

function warningName(args: EmitWarningArgs): string | undefined {
  const [warning, typeOrOptions] = args;
  if (warning instanceof Error) {
    return warning.name;
  }
  if (typeof typeOrOptions === 'string') {
    return typeOrOptions;
  }
  return typeOrOptions?.type;
}

function warningMessage(args: EmitWarningArgs): string {
  const [warning] = args;
  return warning instanceof Error ? warning.message : String(warning);
}

function isSqliteExperimentalWarning(args: EmitWarningArgs): boolean {
  return warningName(args) === 'ExperimentalWarning' && /SQLite/.test(warningMessage(args));
}

function installSqliteWarningFilter(): void {
  const processWithFlag = process as typeof process & { [SQLITE_WARNING_FILTER]?: true };
  if (processWithFlag[SQLITE_WARNING_FILTER]) {
    return;
  }

  const previousEmitWarning = process.emitWarning.bind(process);
  process.emitWarning = ((...args: EmitWarningArgs) => {
    if (isSqliteExperimentalWarning(args)) {
      return;
    }
    return previousEmitWarning(...args);
  }) as typeof process.emitWarning;
  processWithFlag[SQLITE_WARNING_FILTER] = true;
}

installSqliteWarningFilter();

function assertNoBooleanBind(value: unknown): void {
  if (typeof value === 'boolean') {
    throw new TypeError('SQLite boolean bind values are not supported; bind 0 or 1 explicitly.');
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertNoBooleanBind(item);
    }
    return;
  }
  if (value && typeof value === 'object' && !(value instanceof Uint8Array)) {
    for (const item of Object.values(value)) {
      assertNoBooleanBind(item);
    }
  }
}

function validateBindParams(params: unknown[]): void {
  for (const param of params) {
    assertNoBooleanBind(param);
  }
}

function isBindRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value) && !(value instanceof Uint8Array);
}

const DOLLAR_PARAM_PREFIX = '$';

// SQLite named parameters may start with a digit (`:1`, `@1`, `$1`), so the
// name class allows a leading digit. Matches inside string literals (`'12:30'`)
// are harmless: the map is only a lookup for record keys the caller passes.
const NAMED_PARAM_RE = /([:@$])([A-Za-z0-9_]+)/g;

/**
 * Every named placeholder in `sql`, extracted once per prepared statement (PAN-6436).
 * Maps each full placeholder (`@id`) to itself and each bare name (`id`) to its
 * placeholder, preferring `@` over `:` over `$` when one name has several prefixes.
 */
function extractNamedParamMap(sql: string): Map<string, string> | null {
  let map: Map<string, string> | null = null;
  for (const match of sql.matchAll(NAMED_PARAM_RE)) {
    const full = match[0];
    const prefix = match[1]!;
    const bare = match[2]!;
    map ??= new Map<string, string>();
    map.set(full, full);
    const existing = map.get(bare);
    if (
      !existing
      || (prefix === '@' && existing[0] !== '@')
      || (prefix === ':' && existing[0] === DOLLAR_PARAM_PREFIX)
    ) {
      map.set(bare, full);
    }
  }
  return map;
}

/**
 * Rewrite a named-bind record to the statement's placeholders. Keys with no
 * placeholder are dropped (a null map drops every key), because node:sqlite
 * rejects unknown named parameters. Returns the record itself when unchanged.
 */
function normalizeNamedBindRecord(
  paramMap: Map<string, string> | null,
  record: Record<string, unknown>,
): Record<string, unknown> {
  const normalized: Record<string, unknown> = {};
  let changed = false;
  for (const key in record) {
    if (!Object.prototype.hasOwnProperty.call(record, key)) continue;
    const mapped = paramMap?.get(key);
    if (!mapped) {
      changed = true;
      continue;
    }
    normalized[mapped] = record[key];
    if (mapped !== key) changed = true;
  }
  return changed ? normalized : record;
}

function normalizeBindParams(paramMap: Map<string, string> | null, params: SqliteBindParams[]): unknown[] {
  const positional = params.length === 1 && Array.isArray(params[0]) ? params[0] as unknown[] : params;
  // Positional-only calls (the common case) pass straight through without a copy.
  let hasRecord = false;
  for (const param of positional) {
    if (isBindRecord(param)) {
      hasRecord = true;
      break;
    }
  }
  if (!hasRecord) return positional;
  return positional.map((param) => (isBindRecord(param) ? normalizeNamedBindRecord(paramMap, param) : param));
}

function wrapStatement(sql: string, statement: RawStatement): SqliteStatement {
  const paramMap = extractNamedParamMap(sql);
  return {
    run: (...params: SqliteBindParams[]) => {
      validateBindParams(params);
      return statement.run(...normalizeBindParams(paramMap, params));
    },
    get: <TRow = SqliteRow>(...params: SqliteBindParams[]) => {
      validateBindParams(params);
      return statement.get(...normalizeBindParams(paramMap, params)) as TRow | undefined;
    },
    all: <TRow = SqliteRow>(...params: SqliteBindParams[]) => {
      validateBindParams(params);
      return statement.all(...normalizeBindParams(paramMap, params)) as TRow[];
    },
    iterate: <TRow = SqliteRow>(...params: SqliteBindParams[]) => {
      validateBindParams(params);
      return statement.iterate(...normalizeBindParams(paramMap, params)) as IterableIterator<TRow>;
    },
  };
}

function rawPrepare(db: RawDatabase, sql: string): RawStatement {
  if (db.prepare) {
    return db.prepare(sql);
  }
  if (db.query) {
    return db.query(sql);
  }
  throw new Error('SQLite driver does not expose prepare() or query().');
}

function readFirstColumn(row: unknown): unknown {
  if (!row || typeof row !== 'object') {
    return null;
  }
  const values = Object.values(row);
  return values.length === 0 ? null : values[0];
}

function wrapDatabase(raw: RawDatabase): SqliteDatabase {
  let transactionDepth = 0;
  let savepointId = 0;

  const db: SqliteDatabase = {
    exec: (sql: string) => {
      raw.exec(sql);
    },
    prepare: (sql: string) => wrapStatement(sql, rawPrepare(raw, sql)),
    pragma: (sql: string, options?: { simple?: boolean }) => {
      const rows = db.prepare(`PRAGMA ${sql}`).all();
      if (options?.simple) {
        return readFirstColumn(rows[0]);
      }
      return rows;
    },
    transaction: <TArgs extends unknown[], TResult>(fn: (...args: TArgs) => TResult, mode?: 'deferred' | 'immediate') => {
      return (...args: TArgs): TResult => {
        if (transactionDepth === 0) {
          raw.exec(mode === 'deferred' ? 'BEGIN' : 'BEGIN IMMEDIATE');
          transactionDepth = 1;
          let committed = false;
          try {
            const result = fn(...args);
            raw.exec('COMMIT');
            committed = true;
            return result;
          } catch (error) {
            // A failed COMMIT can auto-rollback, and a concurrent writer can end
            // the transaction out from under us — either leaves no active
            // transaction, so this cleanup ROLLBACK throws "no transaction is
            // active" and masks (crashes on) the real error. It crashed
            // `pan flywheel start` via the event-store compaction timer. Roll
            // back best-effort; never let cleanup crash the process.
            if (!committed) {
              try { raw.exec('ROLLBACK'); } catch { /* already resolved — nothing to roll back */ }
            }
            throw error;
          } finally {
            transactionDepth = 0;
          }
        }

        const savepoint = `overdeck_tx_${++savepointId}`;
        raw.exec(`SAVEPOINT ${savepoint}`);
        transactionDepth++;
        let released = false;
        try {
          const result = fn(...args);
          raw.exec(`RELEASE SAVEPOINT ${savepoint}`);
          released = true;
          return result;
        } catch (error) {
          if (!released) {
            raw.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`);
            raw.exec(`RELEASE SAVEPOINT ${savepoint}`);
          }
          throw error;
        } finally {
          transactionDepth--;
        }
      };
    },
    loadExtension: (path: string) => {
      if (!raw.loadExtension) {
        throw new Error('SQLite driver does not support loadable extensions.');
      }
      raw.enableLoadExtension?.(true);
      raw.loadExtension(path);
    },
    close: () => {
      raw.close();
    },
  };

  return db;
}

function loadNodeSqlite(): { DatabaseSync: new (path: string, options?: OpenDatabaseOptions) => RawDatabase } {
  try {
    return _require('node:sqlite') as { DatabaseSync: new (path: string, options?: OpenDatabaseOptions) => RawDatabase };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Unable to load node:sqlite (${message}). Overdeck requires Node 22.16+ or Node 24+ for the bundled SQLite driver; older Node 22 builds may require --experimental-sqlite and are not supported.`,
      { cause: error },
    );
  }
}

/**
 * PAN-3674 (2026-08-13 incident): WAL allows one writer plus many readers, so
 * concurrent processes still collide writer-vs-writer — an unhandled
 * SQLITE_BUSY in an agent host's activity write crashed the PAN-3668 review
 * orchestrator mid-synthesis, after all four reviewers had reported. Every
 * connection now waits up to 5s for a lock instead of throwing immediately.
 */
function withBusyTimeout<TRaw extends RawDatabase>(raw: TRaw): TRaw {
  raw.exec('PRAGMA busy_timeout = 5000');
  return raw;
}

export function openDatabase(path: string, options: OpenDatabaseOptions = {}): SqliteDatabase {
  if (isBunRuntime()) {
    const { Database } = _require('bun:sqlite') as { Database: new (path: string) => RawDatabase };
    return wrapDatabase(withBusyTimeout(new Database(path)));
  }

  const { DatabaseSync } = loadNodeSqlite();
  return wrapDatabase(withBusyTimeout(new DatabaseSync(path, options)));
}

export interface ConnectionPragmaOptions {
  readonly readOnly?: boolean;
  /** Page cache size in KiB, passed as a negative PRAGMA cache_size. */
  readonly cacheSizeKiB: number;
  /** Memory-mapped I/O cap in bytes; 0 disables mmap. */
  readonly mmapSizeBytes: number;
  readonly foreignKeys: boolean;
  /**
   * Set auto_vacuum = INCREMENTAL before journal_mode = WAL. It takes effect only on a
   * database with no tables yet and is a silent no-op on a populated one (PAN-6436).
   */
  readonly incrementalAutoVacuum?: boolean;
}

/** Standard PRAGMAs for a long-lived SQLite connection (PAN-6436). Order matters: auto_vacuum before WAL. */
export function applyConnectionPragmas(db: SqliteDatabase, options: ConnectionPragmaOptions): void {
  if (options.readOnly) {
    db.pragma('query_only = ON');
  } else {
    if (options.incrementalAutoVacuum) db.pragma('auto_vacuum = INCREMENTAL');
    db.pragma('journal_mode = WAL');
    db.pragma('synchronous = NORMAL');
    db.pragma('journal_size_limit = 67108864');
  }
  if (options.foreignKeys) db.pragma('foreign_keys = ON');
  db.pragma(`cache_size = -${options.cacheSizeKiB}`);
  db.pragma(`mmap_size = ${options.mmapSizeBytes}`);
  db.pragma('temp_store = MEMORY');
}

/** A per-connection prepared-statement cache with FIFO eviction at `max` entries (PAN-6436). */
export function createStatementCache(db: SqliteDatabase, max: number): (sql: string) => SqliteStatement {
  const cache = new Map<string, SqliteStatement>();
  return (sql: string) => {
    const cached = cache.get(sql);
    if (cached) return cached;
    if (cache.size >= max) {
      const oldest = cache.keys().next().value;
      if (oldest !== undefined) cache.delete(oldest);
    }
    const statement = db.prepare(sql);
    cache.set(sql, statement);
    return statement;
  };
}
