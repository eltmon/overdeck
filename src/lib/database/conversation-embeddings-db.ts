/**
 * Conversation Embeddings Sidecar Database (PAN-1395)
 *
 * Manages ~/.overdeck/conversations/embeddings.db:
 *   - chunks source table keyed by (session_id, byte_offset); subagent chunks
 *     also carry parent_session_id (schema v2, PAN-3982)
 *   - FTS5 virtual table for BM25 keyword search
 *   - sqlite-vec vec0 virtual table for cosine ANN search
 *   - file_cursors for idempotent incremental indexing
 *   - schema v3 (PAN-5850): chunks.origin ('prompt' | 'injected' | NULL), an FTS
 *     trigger that fires only on text updates, and, when the dimensions are a
 *     multiple of 8, the bit table chunks_vec_bit (vec0, hamming coarse search)
 *     and the int8 table chunk_vec_i8 (plain rowid table, rerank), plus the
 *     resumable index-upgrade state in db_config and file_cursors.upgrade_version
 *
 * Only safe to call from the Node 22 dashboard server — uses the shared SQLite
 * adapter plus the sqlite-vec native extension.
 *
 * Fail-closed: if sqlite-vec cannot be loaded, open() returns { available: false }
 * and no embeddings or vector search are performed.
 */

import { createRequire } from 'node:module';
import { mkdirSync, existsSync } from 'node:fs';
import { dirname } from 'node:path';
import { applyConnectionPragmas, openDatabase, type SqliteDatabase, type SqliteStatement } from './driver.js';
import { parentSessionIdFromPath, sessionIdFromPath } from '../conversation-search/transcript-paths.js';
import type { ChunkOrigin } from '../conversation-search/chunker.js';
import {
  backfillBitBatch,
  backfillOriginBatch,
  listFilesNeedingUpgrade,
  markFileUpgraded,
  purgeChunksInLineRanges,
  type UpgradeBatchResult,
} from './conversation-embeddings-upgrade.js';

const _require = createRequire(import.meta.url);

// ─── Public types ─────────────────────────────────────────────────────────────

export interface ChunkInsert {
  sessionId: string;
  projectId: string;
  /** Parent session UUID for a Claude subagent transcript chunk (PAN-3982). */
  parentSessionId?: string | null;
  role: string;
  ts?: string | null;
  /** `prompt` or `injected` for user chunks, `null` for assistant chunks (PAN-5850). */
  origin?: ChunkOrigin | null;
  byteOffset: number;
  charLength: number;
  text: string;
  tokenCount: number;
  indexedAt: string;
}

export interface ChunkRow {
  rowid: number;
  sessionId: string;
  projectId: string;
  parentSessionId: string | null;
  role: string;
  ts: string | null;
  origin: ChunkOrigin | null;
  byteOffset: number;
  charLength: number;
  text: string;
  tokenCount: number;
  indexedAt: string;
}

export interface ChunkSearchRow extends ChunkRow {
  score: number;
}

/** BM25 keyword search order (PAN-5677): best-scoring chunks, or the newest matching chunks. */
export type ChunkSearchOrder = 'relevance' | 'recent';

/**
 * Which vector search the DB can serve (PAN-5850):
 * - `bit-ready`: the bit and int8 tables are complete; use the two-stage search.
 * - `bit-building`: the bit backfill is still running; no vector search runs.
 * - `float-only`: no bit table (dimensions not a multiple of 8); use the float scan.
 */
export type VectorIndexState =
  | { kind: 'bit-ready' }
  | { kind: 'bit-building'; progressPercent: number }
  | { kind: 'float-only' };

/** Result of the two-stage vector search: both legs, or the bit backfill's progress. */
export type TwoStageVectorResult =
  | { state: 'ready'; rows: ChunkSearchRow[]; promptRows: ChunkSearchRow[] }
  | { state: 'building'; progressPercent: number };

export interface EmbeddingsDbStats {
  chunkCount: number;
  indexedFileCount: number;
  lastIndexedAt: string | null;
}

export interface EmbeddingsDbHandle {
  /** Whether sqlite-vec loaded and schema init succeeded */
  available: boolean;
  /** Reason for unavailability (for health/doctor surfaces) */
  unavailableReason?: string;
  /** Embedding vector dimensions this DB was created with */
  dimensions: number;

  /**
   * Upsert a chunk by (sessionId, byteOffset).
   * Returns the rowid — the same rowid must be used for the vec embedding.
   */
  upsertChunk(chunk: ChunkInsert): number;

  /** The stored text of one chunk, or null. */
  getChunkText(sessionId: string, byteOffset: number): string | null;

  /**
   * Upsert an embedding vector for a given chunk rowid.
   * Must be called after upsertChunk with the returned rowid. When the bit table
   * exists, it also writes the chunk's bit row (`is_prompt` from `origin`) and int8 row.
   */
  upsertEmbedding(rowid: number, embedding: Float32Array, origin?: ChunkOrigin | null): void;

  /** Returns the current byte-offset cursor for a file path, or 0 if not set. */
  getCursor(filePath: string): number;

  /** Persists the byte-offset cursor for a file path. */
  setCursor(filePath: string, byteOffset: number): void;

  /**
   * BM25 keyword search over indexed chunk text; `order: 'recent'` returns the
   * newest matching chunks (by `ts`, NULL last) instead of the best-scoring ones.
   */
  searchBm25(query: string, limit: number, order?: ChunkSearchOrder): ChunkSearchRow[];

  /** Exact float vector search over indexed embeddings (the brute-force scan). */
  searchVector(embedding: Float32Array, limit: number): ChunkSearchRow[];

  /**
   * Two-stage vector search (PAN-5850): a hamming KNN over the bit table, then an
   * int8 L2 rerank. Returns the vector leg (`rows`, up to min(limit, 300)) and the
   * prompt vector leg (`promptRows`, prompt chunks only) in one call, or
   * `building` while the bit backfill is incomplete. `score` is an int8 L2
   * distance; only the order is meaningful.
   */
  searchVectorTwoStage(embedding: Float32Array, opts: { limit: number; promptLimit: number }): TwoStageVectorResult;

  /** Sidecar indexing stats for settings/status surfaces. */
  getStats(): EmbeddingsDbStats;

  /** Which vector search the DB can serve right now (PAN-5850). */
  vectorIndexState(): VectorIndexState;

  /** Index upgrade (PAN-5850 WI-4): tag up to `limit` existing user chunks with their origin. */
  backfillOriginBatch(limit?: number): UpgradeBatchResult;

  /** Index upgrade: quantize up to `limit` existing float vectors into the bit and int8 tables. */
  backfillBitBatch(limit?: number): UpgradeBatchResult;

  /** Index upgrade: delete a session's chunks inside the byte ranges, `limit` rows per transaction. */
  purgeChunksInLineRanges(sessionId: string, ranges: Array<[start: number, end: number]>, limit?: number): UpgradeBatchResult;

  /** Index upgrade: transcripts not yet rescanned for queued messages and purged of blob chunks. */
  listFilesNeedingUpgrade(): string[];

  /** Index upgrade: record that a transcript's rescan and purge finished. */
  markFileUpgraded(filePath: string): void;

  /** Remove all chunks and embeddings for a session (used when a session is deleted). */
  deleteSession(sessionId: string): void;

  /** List every file path with an incremental-indexing cursor. */
  listFileCursors(): string[];

  /** Remove the incremental-indexing cursor for a file (used when the file is deleted). */
  deleteCursor(filePath: string): void;
  /** Run `fn` in one BEGIN IMMEDIATE transaction; a nested call joins the outer one. `fn` must not await. */
  runInTransaction<T>(fn: () => T): T;

  /** Close the DB connection. */
  close(): void;
}

export interface OpenEmbeddingsDbOptions {
  /** Test hook: override the sqlite-vec loadable extension path. */
  sqliteVecPath?: string;
}

// ─── Schema ───────────────────────────────────────────────────────────────────

const SCHEMA_VERSION = 4;

/** db_config keys for the resumable v3 index upgrade (PAN-5850). */
export const UPGRADE_V3_CONFIG_KEYS = {
  originUntil: 'upgrade_v3_origin_until',
  originCursor: 'upgrade_v3_origin_cursor',
  bitUntil: 'upgrade_v3_bit_until',
  bitCursor: 'upgrade_v3_bit_cursor',
} as const;

/** Coarse hamming candidates for the vector leg; measured on the live index (PAN-5850 WI-3). */
export const VECTOR_COARSE_MAX = 300;

/** The bit and int8 tables exist only when a bit vector fills whole bytes. */
export function supportsBitIndex(dimensions: number): boolean {
  return dimensions % 8 === 0;
}

function tableExists(db: SqliteDatabase, tableName: string): boolean {
  const row = db
    .prepare(`SELECT 1 FROM sqlite_master WHERE type IN ('table', 'virtual table') AND name = ?`)
    .get(tableName) as { 1: number } | undefined;
  return row !== undefined;
}

function getConfigValue(db: SqliteDatabase, key: string): string | undefined {
  if (!tableExists(db, 'db_config')) return undefined;
  return (db.prepare('SELECT value FROM db_config WHERE key = ?').get(key) as { value: string } | undefined)?.value;
}

// Fires only when `text` changes, so updating `origin` or other columns leaves
// the FTS index alone (PAN-5850 FR-4).
const CHUNKS_AU_TRIGGER_BODY = `AFTER UPDATE OF text ON chunks BEGIN
      INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
      INSERT INTO chunks_fts(rowid, text) VALUES (new.rowid, new.text);
    END;`;

function initSchema(db: SqliteDatabase, dimensions: number): void {
  db.exec(`
    -- Source of truth: one row per indexed chunk, rowid shared with FTS + vec
    CREATE TABLE IF NOT EXISTS chunks (
      rowid       INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id  TEXT    NOT NULL,
      project_id  TEXT    NOT NULL,
      parent_session_id TEXT,
      role        TEXT    NOT NULL,
      ts          TEXT,
      origin      TEXT,
      byte_offset INTEGER NOT NULL,
      char_length INTEGER NOT NULL,
      text        TEXT    NOT NULL,
      token_count INTEGER NOT NULL DEFAULT 0,
      indexed_at  TEXT    NOT NULL,
      UNIQUE(session_id, byte_offset)
    );

    -- FTS5 for BM25 keyword search; content= keeps text stored in chunks
    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_fts USING fts5(
      text,
      content='chunks',
      content_rowid='rowid',
      tokenize='porter ascii'
    );

    -- Triggers to keep chunks_fts in sync with chunks
    CREATE TRIGGER IF NOT EXISTS chunks_ai AFTER INSERT ON chunks BEGIN
      INSERT INTO chunks_fts(rowid, text) VALUES (new.rowid, new.text);
    END;
    CREATE TRIGGER IF NOT EXISTS chunks_au ${CHUNKS_AU_TRIGGER_BODY}
    CREATE TRIGGER IF NOT EXISTS chunks_ad AFTER DELETE ON chunks BEGIN
      INSERT INTO chunks_fts(chunks_fts, rowid, text) VALUES ('delete', old.rowid, old.text);
    END;

    -- Incremental indexing cursors (one row per JSONL file)
    CREATE TABLE IF NOT EXISTS file_cursors (
      file_path   TEXT PRIMARY KEY,
      byte_offset INTEGER NOT NULL DEFAULT 0,
      updated_at  TEXT NOT NULL,
      upgrade_version INTEGER NOT NULL DEFAULT 0
    );

    -- DB metadata (dimensions, schema version, etc.)
    CREATE TABLE IF NOT EXISTS db_config (
      key   TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
  `);

  // vec0 dimensions are baked into the CREATE TABLE statement.
  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS chunks_vec USING vec0(
      embedding float[${dimensions}]
    );
  `);

  db.prepare(`INSERT OR IGNORE INTO db_config(key, value) VALUES (?, ?)`).run('dimensions', String(dimensions));
}

function hasColumn(db: SqliteDatabase, table: string, column: string): boolean {
  return (db.pragma(`table_info(${table})`) as Array<{ name: string }>).some((c) => c.name === column);
}

/**
 * v1 → v2: nullable parent pointer for subagent chunks, backfilled once from the
 * absolute cursor paths so already-indexed subagent files need no re-embed
 * (PAN-3982). Tolerates a concurrent handle adding the column first.
 */
function migrateSchema(db: SqliteDatabase, dimensions: number): void {
  if (!hasColumn(db, 'chunks', 'parent_session_id')) {
    try {
      db.exec('ALTER TABLE chunks ADD COLUMN parent_session_id TEXT');
    } catch (err) {
      if (!/duplicate column name/i.test(String(err))) throw err;
    }
  }

  const version = db.pragma('user_version', { simple: true }) as number;
  if (version < 2) {
    const backfill = db.prepare('UPDATE chunks SET parent_session_id = ? WHERE session_id = ? AND parent_session_id IS NULL');
    const cursors = db.prepare('SELECT file_path FROM file_cursors').all() as Array<{ file_path: string }>;
    db.transaction(() => {
      for (const { file_path } of cursors) {
        const parent = parentSessionIdFromPath(file_path);
        if (parent) backfill.run(parent, sessionIdFromPath(file_path));
      }
    })();
    db.pragma('user_version = 2');
  }

  if (version < 3) migrateToV3(db, dimensions);
  if (version < 4) migrateToV4(db);

  db.prepare(`INSERT OR REPLACE INTO db_config(key, value) VALUES (?, ?)`).run('schema_version', String(SCHEMA_VERSION));
}

function addColumnIfMissing(db: SqliteDatabase, table: string, column: string, definition: string): void {
  if (hasColumn(db, table, column)) return;
  try {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  } catch (err) {
    if (!/duplicate column name/i.test(String(err))) throw err;
  }
}

/**
 * v2 → v3 (PAN-5850): origin column, text-only FTS update trigger, bit and int8
 * tables, and the upgrade state. Runs under BEGIN IMMEDIATE and re-reads
 * user_version after taking the lock, because the main-thread indexer and the
 * DB worker threads each open a handle at boot and would otherwise interleave
 * the trigger swap or seed the upgrade state twice.
 */
function migrateToV3(db: SqliteDatabase, dimensions: number): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const lockedVersion = db.pragma('user_version', { simple: true }) as number;
    if (lockedVersion < 3) {
      addColumnIfMissing(db, 'chunks', 'origin', 'TEXT');
      addColumnIfMissing(db, 'file_cursors', 'upgrade_version', 'INTEGER NOT NULL DEFAULT 0');
      db.exec(`DROP TRIGGER IF EXISTS chunks_au; CREATE TRIGGER chunks_au ${CHUNKS_AU_TRIGGER_BODY}`);
      if (supportsBitIndex(dimensions)) {
        db.exec(`
          CREATE VIRTUAL TABLE IF NOT EXISTS chunks_vec_bit USING vec0(embedding bit[${dimensions}], is_prompt integer);
          CREATE TABLE IF NOT EXISTS chunk_vec_i8 (rowid INTEGER PRIMARY KEY, embedding BLOB NOT NULL);
        `);
      }
      const maxRowid = (db.prepare('SELECT coalesce(max(rowid), 0) AS maxRowid FROM chunks').get() as { maxRowid: number }).maxRowid;
      const seed = db.prepare('INSERT OR IGNORE INTO db_config(key, value) VALUES (?, ?)');
      seed.run(UPGRADE_V3_CONFIG_KEYS.originUntil, String(maxRowid));
      seed.run(UPGRADE_V3_CONFIG_KEYS.originCursor, '0');
      seed.run(UPGRADE_V3_CONFIG_KEYS.bitUntil, String(maxRowid));
      seed.run(UPGRADE_V3_CONFIG_KEYS.bitCursor, '0');
      db.pragma('user_version = 3');
    }
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

/**
 * v3 → v4 (PAN-6437): trigger-maintained chunk counter, so getStats() never
 * scans chunks. Runs under BEGIN IMMEDIATE and re-reads user_version under the
 * lock, like migrateToV3, so concurrent openers migrate once.
 */
function migrateToV4(db: SqliteDatabase): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    const lockedVersion = db.pragma('user_version', { simple: true }) as number;
    if (lockedVersion < 4) {
      db.exec(`
        CREATE TABLE IF NOT EXISTS chunks_meta (
          id          INTEGER PRIMARY KEY CHECK (id = 1),
          chunk_count INTEGER NOT NULL
        );
        INSERT OR REPLACE INTO chunks_meta(id, chunk_count) VALUES (1, (SELECT COUNT(*) FROM chunks));
        DROP TRIGGER IF EXISTS chunks_meta_ai;
        CREATE TRIGGER chunks_meta_ai AFTER INSERT ON chunks BEGIN
          UPDATE chunks_meta SET chunk_count = chunk_count + 1 WHERE id = 1;
        END;
        DROP TRIGGER IF EXISTS chunks_meta_ad;
        CREATE TRIGGER chunks_meta_ad AFTER DELETE ON chunks BEGIN
          UPDATE chunks_meta SET chunk_count = chunk_count - 1 WHERE id = 1;
        END;
      `);
      db.pragma('user_version = 4');
    }
    db.exec('COMMIT');
  } catch (err) {
    try { db.exec('ROLLBACK'); } catch { /* no active transaction */ }
    throw err;
  }
}

// ─── Prepared statement cache ─────────────────────────────────────────────────

interface BitStmts {
  deleteBitByRowid: SqliteStatement;
  insertBit: SqliteStatement;
  upsertInt8: SqliteStatement;
  deleteBitBySession: SqliteStatement;
  deleteInt8BySession: SqliteStatement;
}

interface Stmts {
  upsertChunk: SqliteStatement;
  deleteEmbeddingByRowid: SqliteStatement;
  upsertEmbedding: SqliteStatement;
  getChunkText: SqliteStatement;
  getCursor: SqliteStatement;
  setCursor: SqliteStatement;
  deleteChunksBySession: SqliteStatement;
  deleteEmbeddingsBySession: SqliteStatement;
  listFileCursors: SqliteStatement;
  deleteCursor: SqliteStatement;
  /** Present only when the bit and int8 tables exist. */
  bit: BitStmts | null;
}

function prepareBitStmts(db: SqliteDatabase): BitStmts | null {
  if (!tableExists(db, 'chunks_vec_bit') || !tableExists(db, 'chunk_vec_i8')) return null;
  return {
    deleteBitByRowid: db.prepare(`DELETE FROM chunks_vec_bit WHERE rowid = CAST(? AS INTEGER)`),
    // node:sqlite binds JS numbers as REAL; vec0 refuses REAL for the rowid and
    // for an integer metadata column, so both go through CAST.
    insertBit: db.prepare(`
      INSERT INTO chunks_vec_bit(rowid, embedding, is_prompt)
      VALUES (CAST(? AS INTEGER), vec_quantize_binary(?), CAST(? AS INTEGER))
    `),
    upsertInt8: db.prepare(`
      INSERT OR REPLACE INTO chunk_vec_i8(rowid, embedding) VALUES (CAST(? AS INTEGER), vec_quantize_int8(?, 'unit'))
    `),
    deleteBitBySession: db.prepare(`
      DELETE FROM chunks_vec_bit WHERE rowid IN (SELECT rowid FROM chunks WHERE session_id = ?)
    `),
    deleteInt8BySession: db.prepare(`
      DELETE FROM chunk_vec_i8 WHERE rowid IN (SELECT rowid FROM chunks WHERE session_id = ?)
    `),
  };
}

function prepareStmts(db: SqliteDatabase): Stmts {
  return {
    bit: prepareBitStmts(db),
    upsertChunk: db.prepare(`
      INSERT INTO chunks(session_id, project_id, parent_session_id, role, ts, origin, byte_offset, char_length, text, token_count, indexed_at)
      VALUES (@sessionId, @projectId, @parentSessionId, @role, @ts, @origin, @byteOffset, @charLength, @text, @tokenCount, @indexedAt)
      ON CONFLICT(session_id, byte_offset) DO UPDATE SET
        project_id   = excluded.project_id,
        parent_session_id = excluded.parent_session_id,
        role         = excluded.role,
        ts           = excluded.ts,
        origin       = excluded.origin,
        char_length  = excluded.char_length,
        text         = excluded.text,
        token_count  = excluded.token_count,
        indexed_at   = excluded.indexed_at
      RETURNING rowid
    `),
    deleteEmbeddingByRowid: db.prepare(`
      DELETE FROM chunks_vec WHERE rowid = CAST(? AS INTEGER)
    `),
    upsertEmbedding: db.prepare(`
      INSERT INTO chunks_vec(rowid, embedding) VALUES (CAST(? AS INTEGER), ?)
    `),
    getChunkText: db.prepare(`
      SELECT text FROM chunks WHERE session_id = ? AND byte_offset = ?
    `),
    getCursor: db.prepare(`
      SELECT byte_offset FROM file_cursors WHERE file_path = ?
    `),
    // A file first indexed under v3 needs no index upgrade, so a new cursor row
    // starts at upgrade_version 3; an existing row keeps its upgrade_version.
    setCursor: db.prepare(`
      INSERT INTO file_cursors(file_path, byte_offset, updated_at, upgrade_version)
      VALUES (?, ?, ?, 3)
      ON CONFLICT(file_path) DO UPDATE SET byte_offset = excluded.byte_offset, updated_at = excluded.updated_at
    `),
    deleteChunksBySession: db.prepare(`
      DELETE FROM chunks WHERE session_id = ?
    `),
    deleteEmbeddingsBySession: db.prepare(`
      DELETE FROM chunks_vec WHERE rowid IN (
        SELECT rowid FROM chunks WHERE session_id = ?
      )
    `),
    listFileCursors: db.prepare(`
      SELECT file_path FROM file_cursors
    `),
    deleteCursor: db.prepare(`
      DELETE FROM file_cursors WHERE file_path = ?
    `),
  };
}

interface DbChunkSearchRow {
  rowid: number;
  session_id: string;
  project_id: string;
  parent_session_id: string | null;
  role: string;
  ts: string | null;
  origin: ChunkOrigin | null;
  byte_offset: number;
  char_length: number;
  text: string;
  token_count: number;
  indexed_at: string;
  score: number;
}

function mapSearchRow(row: DbChunkSearchRow): ChunkSearchRow {
  return {
    rowid: row.rowid,
    sessionId: row.session_id,
    projectId: row.project_id,
    parentSessionId: row.parent_session_id,
    role: row.role,
    ts: row.ts,
    origin: row.origin ?? null,
    byteOffset: row.byte_offset,
    charLength: row.char_length,
    text: row.text,
    tokenCount: row.token_count,
    indexedAt: row.indexed_at,
    score: row.score,
  };
}

// ─── Factory ──────────────────────────────────────────────────────────────────

/**
 * Open (or create) the conversation embeddings sidecar DB.
 *
 * @param dbPath   Absolute path to the embeddings.db file.
 * @param dimensions  Embedding vector size (must match what was used to create the DB).
 */
export function openEmbeddingsDb(
  dbPath: string,
  dimensions: number,
  options: OpenEmbeddingsDbOptions = {},
): EmbeddingsDbHandle {
  const unavailable = (reason: string): EmbeddingsDbHandle => ({
    available: false,
    unavailableReason: reason,
    dimensions,
    upsertChunk: () => { throw new Error(`EmbeddingsDb unavailable: ${reason}`); },
    upsertEmbedding: () => { throw new Error(`EmbeddingsDb unavailable: ${reason}`); },
    getChunkText: () => null,
    getCursor: () => 0,
    setCursor: () => {},
    searchBm25: () => { throw new Error(`EmbeddingsDb unavailable: ${reason}`); },
    searchVector: () => { throw new Error(`EmbeddingsDb unavailable: ${reason}`); },
    searchVectorTwoStage: () => { throw new Error(`EmbeddingsDb unavailable: ${reason}`); },
    getStats: () => ({ chunkCount: 0, indexedFileCount: 0, lastIndexedAt: null }),
    vectorIndexState: () => ({ kind: 'float-only' }),
    backfillOriginBatch: () => ({ done: true, processed: 0 }),
    backfillBitBatch: () => ({ done: true, processed: 0 }),
    purgeChunksInLineRanges: () => ({ done: true, processed: 0 }),
    listFilesNeedingUpgrade: () => [],
    markFileUpgraded: () => {},
    deleteSession: () => {},
    listFileCursors: () => [],
    deleteCursor: () => {},
    runInTransaction: <T>(fn: () => T): T => fn(),
    close: () => {},
  });

  if (!Number.isInteger(dimensions) || dimensions <= 0) {
    return unavailable(`Invalid embedding dimensions: ${dimensions}`);
  }

  let db: SqliteDatabase;
  try {
    const dir = dirname(dbPath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true });
    db = openDatabase(dbPath, { allowExtension: true });
  } catch (err) {
    return unavailable(`Failed to open DB at ${dbPath}: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    // sqlite-vec must be loaded before creating/querying vec0 virtual tables.
    const { getLoadablePath } = _require('sqlite-vec') as { getLoadablePath: () => string };
    db.loadExtension(options.sqliteVecPath ?? getLoadablePath());
  } catch (err) {
    db.close();
    return unavailable(`sqlite-vec extension failed to load: ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    // PAN-6437: bounded native memory on the multi-GB embeddings DB; worker-lane
    // page cache as in PAN-6436, mmap off so the file never inflates RSS.
    applyConnectionPragmas(db, { cacheSizeKiB: 16_000, mmapSizeBytes: 0, foreignKeys: true });

    const existingDims = getConfigValue(db, 'dimensions');
    if (existingDims !== undefined && parseInt(existingDims, 10) !== dimensions) {
      db.close();
      return unavailable(
        `Embedding dimension mismatch: DB was created with ${existingDims} dimensions but config requests ${dimensions}. Delete ${dbPath} to reindex.`,
      );
    }

    initSchema(db, dimensions);
    migrateSchema(db, dimensions);
  } catch (err) {
    db.close();
    return unavailable(`Schema init failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const stmts = prepareStmts(db);

  const readVectorIndexState = (): VectorIndexState => {
    if (!stmts.bit) return { kind: 'float-only' };
    const until = Number(getConfigValue(db, UPGRADE_V3_CONFIG_KEYS.bitUntil) ?? 0);
    const cursor = Number(getConfigValue(db, UPGRADE_V3_CONFIG_KEYS.bitCursor) ?? 0);
    if (cursor >= until) return { kind: 'bit-ready' };
    return { kind: 'bit-building', progressPercent: Math.floor((100 * cursor) / until) };
  };

  let txDepth = 0;
  const runInTransaction = <T>(fn: () => T): T => {
    if (txDepth > 0) return fn();
    db.exec('BEGIN IMMEDIATE');
    txDepth = 1;
    let committed = false;
    try {
      const value = fn();
      db.exec('COMMIT');
      committed = true;
      return value;
    } catch (err) {
      if (!committed) {
        try { db.exec('ROLLBACK'); } catch { /* already rolled back */ }
      }
      throw err;
    } finally {
      txDepth = 0;
    }
  };

  const searchFloat = (vector: Buffer, limit: number): ChunkSearchRow[] => {
    const rows = db.prepare(`
      SELECT c.rowid, c.session_id, c.project_id, c.parent_session_id, c.role, c.ts, c.origin, c.byte_offset, c.char_length, c.text, c.token_count, c.indexed_at,
             v.distance AS score
      FROM chunks_vec v
      JOIN chunks c ON c.rowid = v.rowid
      WHERE v.embedding MATCH ? AND k = ?
      ORDER BY v.distance ASC
    `).all(vector, limit) as DbChunkSearchRow[];
    return rows.map(mapSearchRow);
  };

  return {
    available: true,
    dimensions,

    upsertChunk(chunk: ChunkInsert): number {
      const row = stmts.upsertChunk.get({
        ...chunk,
        ts: chunk.ts ?? null,
        origin: chunk.origin ?? null,
        parentSessionId: chunk.parentSessionId ?? null,
      }) as { rowid: number };
      return row.rowid;
    },

    upsertEmbedding(rowid: number, embedding: Float32Array, origin?: ChunkOrigin | null): void {
      if (embedding.length !== dimensions) {
        throw new Error(`Embedding dimension mismatch: expected ${dimensions}, received ${embedding.length}`);
      }
      const vector = Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength);
      stmts.deleteEmbeddingByRowid.run(rowid);
      stmts.upsertEmbedding.run(rowid, vector);
      if (stmts.bit) {
        stmts.bit.deleteBitByRowid.run(rowid);
        stmts.bit.insertBit.run(rowid, vector, origin === 'prompt' ? 1 : 0);
        stmts.bit.upsertInt8.run(rowid, vector);
      }
    },

    getChunkText(sessionId: string, byteOffset: number): string | null {
      const row = stmts.getChunkText.get(sessionId, byteOffset) as { text: string } | undefined;
      return row?.text ?? null;
    },

    getCursor(filePath: string): number {
      const row = stmts.getCursor.get(filePath) as { byte_offset: number } | undefined;
      return row?.byte_offset ?? 0;
    },

    setCursor(filePath: string, byteOffset: number): void {
      stmts.setCursor.run(filePath, byteOffset, new Date().toISOString());
    },

    searchBm25(query: string, limit: number, order: ChunkSearchOrder = 'relevance'): ChunkSearchRow[] {
      // SQLite takes the other columns from the row that holds the max(), so each session gives its newest match (PAN-2649).
      const rows = db.prepare(order === 'recent' ? `
        SELECT c.rowid, c.session_id, c.project_id, c.parent_session_id, c.role, max(c.ts) AS ts, c.origin, c.byte_offset, c.char_length, c.text, c.token_count, c.indexed_at,
               0 AS score
        FROM chunks_fts
        JOIN chunks c ON c.rowid = chunks_fts.rowid
        WHERE chunks_fts MATCH ? AND c.origin IS NOT 'injected'
        GROUP BY c.session_id
        ORDER BY max(c.ts) DESC, c.rowid DESC
        LIMIT ?
      ` : `
        SELECT c.rowid, c.session_id, c.project_id, c.parent_session_id, c.role, c.ts, c.origin, c.byte_offset, c.char_length, c.text, c.token_count, c.indexed_at,
               bm25(chunks_fts) AS score
        FROM chunks_fts
        JOIN chunks c ON c.rowid = chunks_fts.rowid
        WHERE chunks_fts MATCH ?
        ORDER BY bm25(chunks_fts) ASC
        LIMIT ?
      `).all(query, limit) as DbChunkSearchRow[];
      return rows.map(mapSearchRow);
    },

    searchVector(embedding: Float32Array, limit: number): ChunkSearchRow[] {
      return searchFloat(Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength), limit);
    },

    searchVectorTwoStage(embedding: Float32Array, opts: { limit: number; promptLimit: number }): TwoStageVectorResult {
      const vector = Buffer.from(embedding.buffer, embedding.byteOffset, embedding.byteLength);
      const state = readVectorIndexState();
      if (state.kind === 'bit-building') return { state: 'building', progressPercent: state.progressPercent };
      if (state.kind === 'float-only') return { state: 'ready', rows: searchFloat(vector, opts.limit), promptRows: [] };

      // Coarse step: hamming KNN over the 1-bit vectors.
      const coarseK = Math.min(opts.limit, VECTOR_COARSE_MAX);
      const coarseIds = coarseK > 0
        ? (db.prepare(`
            SELECT rowid FROM chunks_vec_bit WHERE embedding MATCH vec_quantize_binary(?) AND k = ?
          `).all(vector, coarseK) as Array<{ rowid: number }>).map((row) => row.rowid)
        : [];
      const promptIds = opts.promptLimit > 0
        ? (db.prepare(`
            SELECT rowid FROM chunks_vec_bit WHERE embedding MATCH vec_quantize_binary(?) AND k = ? AND is_prompt = 1
          `).all(vector, opts.promptLimit) as Array<{ rowid: number }>).map((row) => row.rowid)
        : [];
      const candidates = [...new Set([...coarseIds, ...promptIds])];
      if (candidates.length === 0) return { state: 'ready', rows: [], promptRows: [] };

      // Rerank step: int8 L2 distance, one B-tree seek per candidate in the plain table.
      const placeholders = candidates.map(() => '?').join(', ');
      const query = (db.prepare(`SELECT vec_quantize_int8(?, 'unit') AS q`).get(vector) as { q: Uint8Array }).q;
      const scores = new Map<number, number>();
      for (const row of db.prepare(`
        SELECT rowid, vec_distance_l2(vec_int8(embedding), vec_int8(?)) AS score
        FROM chunk_vec_i8 WHERE rowid IN (${placeholders})
      `).all(query, ...candidates) as Array<{ rowid: number; score: number }>) {
        scores.set(row.rowid, row.score);
      }
      const chunkById = new Map<number, DbChunkSearchRow>();
      for (const row of db.prepare(`
        SELECT rowid, session_id, project_id, parent_session_id, role, ts, origin, byte_offset, char_length, text, token_count, indexed_at, 0 AS score
        FROM chunks WHERE rowid IN (${placeholders})
      `).all(...candidates) as DbChunkSearchRow[]) {
        chunkById.set(row.rowid, row);
      }

      // A candidate with no int8 row or no chunk row is dropped.
      const ranked = (ids: number[]): ChunkSearchRow[] => ids
        .flatMap((id) => {
          const chunk = chunkById.get(id);
          const score = scores.get(id);
          return chunk && score !== undefined ? [mapSearchRow({ ...chunk, score })] : [];
        })
        .sort((a, b) => a.score - b.score);
      return { state: 'ready', rows: ranked(coarseIds), promptRows: ranked(promptIds) };
    },

    getStats(): EmbeddingsDbStats {
      // Aggregating indexed_at over the chunks table scans every row (~9s on a 3GB DB);
      // file_cursors.updated_at tracks the same recency and file_cursors is small (~0.4ms
      // to scan), so read it from there instead. The chunk count comes from the
      // trigger-maintained v4 counter, never a COUNT(*) scan (PAN-6437).
      const meta = db.prepare('SELECT chunk_count AS chunkCount FROM chunks_meta WHERE id = 1').get() as { chunkCount: number } | undefined;
      const cursors = db.prepare(`SELECT count(*) AS indexedFileCount, max(updated_at) AS lastIndexedAt FROM file_cursors WHERE byte_offset > 0`).get() as { indexedFileCount: number; lastIndexedAt: string | null };
      return {
        chunkCount: meta?.chunkCount ?? 0,
        indexedFileCount: cursors.indexedFileCount,
        lastIndexedAt: cursors.lastIndexedAt,
      };
    },

    vectorIndexState(): VectorIndexState {
      return readVectorIndexState();
    },

    backfillOriginBatch(limit?: number): UpgradeBatchResult {
      return backfillOriginBatch(db, UPGRADE_V3_CONFIG_KEYS, limit);
    },

    backfillBitBatch(limit?: number): UpgradeBatchResult {
      return backfillBitBatch(db, UPGRADE_V3_CONFIG_KEYS, stmts.bit !== null, limit);
    },

    purgeChunksInLineRanges(sessionId: string, ranges: Array<[start: number, end: number]>, limit?: number): UpgradeBatchResult {
      return purgeChunksInLineRanges(db, stmts.bit !== null, sessionId, ranges, limit);
    },

    listFilesNeedingUpgrade(): string[] {
      return listFilesNeedingUpgrade(db);
    },

    markFileUpgraded(filePath: string): void {
      markFileUpgraded(db, filePath);
    },

    deleteSession(sessionId: string): void {
      runInTransaction(() => {
        stmts.bit?.deleteBitBySession.run(sessionId);
        stmts.bit?.deleteInt8BySession.run(sessionId);
        stmts.deleteEmbeddingsBySession.run(sessionId);
        stmts.deleteChunksBySession.run(sessionId);
      });
    },

    listFileCursors(): string[] {
      const rows = stmts.listFileCursors.all() as Array<{ file_path: string }>;
      return rows.map((row) => row.file_path);
    },

    deleteCursor(filePath: string): void {
      stmts.deleteCursor.run(filePath);
    },

    runInTransaction,

    close(): void {
      db.close();
    },
  };
}

// ─── Dimension lookup ─────────────────────────────────────────────────────────

/** Returns the standard embedding dimension for a known model, or a safe default. */
export function dimensionsForModel(model: string): number {
  if (model.includes('3-large')) return 3072;
  if (model.includes('3-small')) return 1536;
  // Default: text-embedding-3-small
  return 1536;
}
