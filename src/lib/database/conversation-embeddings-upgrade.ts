/**
 * Index-upgrade batch steps for the conversation embeddings DB (PAN-5850 WI-4).
 *
 * An index built before schema v3 has no `chunks.origin`, no bit or int8 rows,
 * and still holds chunks copied from `api-request-blob` lines. These steps move
 * it to v3 in the background without re-embedding anything:
 *
 *   1. backfillOriginBatch: tag existing user chunks `prompt` or `injected`.
 *   2. backfillBitBatch: quantize existing float vectors into the bit and int8 tables.
 *   3. purgeChunksInLineRanges: delete the chunks a file's blob lines produced,
 *      after that file's queued messages were re-indexed.
 *
 * Each step holds no write transaction longer than one batch, and its progress
 * lives in db_config (the cursors seeded by the v3 migration), so a restart
 * resumes where it stopped. EmbeddingsDbHandle exposes these as methods; they
 * live here to keep conversation-embeddings-db.ts under the file-size ceiling.
 */

import { classifyUserPayloadOrigin, type ChunkOrigin } from '../conversation-search/chunker.js';
import type { SqliteDatabase } from './driver.js';

export interface UpgradeBatchResult {
  done: boolean;
  processed: number;
}

export interface UpgradeConfigKeys {
  originUntil: string;
  originCursor: string;
  bitUntil: string;
  bitCursor: string;
}

/** Chunker window size and overlap (chunker.ts DEFAULT_MAX_TOKENS / DEFAULT_OVERLAP_TOKENS). */
const WINDOW_TOKENS = 512;
const OVERLAP_TOKENS = 64;

function readNumber(db: SqliteDatabase, key: string): number {
  const row = db.prepare('SELECT value FROM db_config WHERE key = ?').get(key) as { value: string } | undefined;
  return Number(row?.value ?? 0);
}

function writeNumber(db: SqliteDatabase, key: string, value: number): void {
  db.prepare('INSERT OR REPLACE INTO db_config(key, value) VALUES (?, ?)').run(key, String(value));
}

/** Run `fn` under one write transaction, taking the write lock up front. */
function inWriteTransaction(db: SqliteDatabase, fn: () => void): void {
  db.exec('BEGIN IMMEDIATE');
  try {
    fn();
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

interface OriginRow {
  rowid: number;
  session_id: string;
  parent_session_id: string | null;
  role: string;
  ts: string | null;
  text: string;
  token_count: number;
  origin: ChunkOrigin | null;
}

function tokens(text: string): string[] {
  return text.match(/\S+/g) ?? [];
}

/**
 * A row continues the previous row's payload when both come from the same
 * session and record (same ts), the previous window is full, and its last 64
 * tokens are this row's first 64: the chunker's window overlap.
 */
function continuesPrevious(prev: OriginRow, row: OriginRow): boolean {
  if (prev.session_id !== row.session_id || prev.ts !== row.ts || prev.token_count !== WINDOW_TOKENS) return false;
  const prevTail = tokens(prev.text).slice(-OVERLAP_TOKENS);
  const head = tokens(row.text).slice(0, OVERLAP_TOKENS);
  return prevTail.length === OVERLAP_TOKENS && prevTail.every((token, index) => token === head[index]);
}

/**
 * Tag up to `limit` existing user chunks with their origin. History has no
 * record fields (isMeta, origin.kind, ...), so only the parent pointer and the
 * text decide; a continuation window takes the origin of the window before it.
 */
export function backfillOriginBatch(db: SqliteDatabase, keys: UpgradeConfigKeys, limit = 2000): UpgradeBatchResult {
  const until = readNumber(db, keys.originUntil);
  const cursor = readNumber(db, keys.originCursor);
  if (cursor >= until) return { done: true, processed: 0 };

  const columns = 'rowid, session_id, parent_session_id, role, ts, text, token_count, origin';
  const rows = db.prepare(`
    SELECT ${columns} FROM chunks WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?
  `).all(cursor, until, limit) as OriginRow[];
  // The last row of the previous batch, already tagged, carries a continuation across batches.
  let prev = cursor > 0
    ? (db.prepare(`SELECT ${columns} FROM chunks WHERE rowid <= ? ORDER BY rowid DESC LIMIT 1`).get(cursor) as OriginRow | undefined) ?? null
    : null;

  const updates: Array<{ rowid: number; origin: ChunkOrigin }> = [];
  for (const row of rows) {
    if (row.role === 'user' && row.origin === null) {
      row.origin = prev && prev.role === 'user' && prev.origin !== null && continuesPrevious(prev, row)
        ? prev.origin
        : classifyUserPayloadOrigin({ text: row.text, parentSessionId: row.parent_session_id });
      updates.push({ rowid: row.rowid, origin: row.origin });
    }
    prev = row;
  }

  const nextCursor = rows.length > 0 ? rows[rows.length - 1]!.rowid : until;
  inWriteTransaction(db, () => {
    const update = db.prepare('UPDATE chunks SET origin = ? WHERE rowid = ? AND origin IS NULL');
    for (const { rowid, origin } of updates) update.run(origin, rowid);
    writeNumber(db, keys.originCursor, nextCursor);
  });
  return { done: nextCursor >= until, processed: rows.length };
}

/**
 * Quantize up to `limit` existing float vectors into the bit and int8 tables.
 * Waits for the origin backfill, because `is_prompt` comes from `origin`. A row
 * a live re-embed already wrote is skipped; a vector with no chunk row is skipped.
 */
export function backfillBitBatch(db: SqliteDatabase, keys: UpgradeConfigKeys, hasBitTables: boolean, limit = 2000): UpgradeBatchResult {
  if (readNumber(db, keys.originCursor) < readNumber(db, keys.originUntil)) return { done: false, processed: 0 };
  if (!hasBitTables) return { done: true, processed: 0 };
  const until = readNumber(db, keys.bitUntil);
  const cursor = readNumber(db, keys.bitCursor);
  if (cursor >= until) return { done: true, processed: 0 };

  // Read before the write transaction: the quantizing scan is the slow part.
  const vectors = db.prepare(`
    SELECT rowid, vec_quantize_binary(embedding) AS b, vec_quantize_int8(embedding, 'unit') AS i
    FROM chunks_vec WHERE rowid > ? AND rowid <= ? ORDER BY rowid LIMIT ?
  `).all(cursor, until, limit) as Array<{ rowid: number; b: Uint8Array; i: Uint8Array }>;
  const nextCursor = vectors.length > 0 ? vectors[vectors.length - 1]!.rowid : until;
  if (vectors.length === 0) {
    writeNumber(db, keys.bitCursor, nextCursor);
    return { done: true, processed: 0 };
  }

  const ids = vectors.map((vector) => vector.rowid);
  const placeholders = ids.map(() => '?').join(', ');
  const originById = new Map(
    (db.prepare(`SELECT rowid, origin FROM chunks WHERE rowid IN (${placeholders})`).all(...ids) as Array<{ rowid: number; origin: ChunkOrigin | null }>)
      .map((row) => [row.rowid, row.origin]),
  );

  let processed = 0;
  inWriteTransaction(db, () => {
    const existing = new Set(
      (db.prepare(`SELECT rowid FROM chunks_vec_bit WHERE rowid IN (${placeholders})`).all(...ids) as Array<{ rowid: number }>)
        .map((row) => row.rowid),
    );
    const insertBit = db.prepare(`
      INSERT INTO chunks_vec_bit(rowid, embedding, is_prompt) VALUES (CAST(? AS INTEGER), vec_bit(?), CAST(? AS INTEGER))
    `);
    const insertInt8 = db.prepare('INSERT OR IGNORE INTO chunk_vec_i8(rowid, embedding) VALUES (CAST(? AS INTEGER), ?)');
    for (const vector of vectors) {
      if (!originById.has(vector.rowid)) continue;
      if (!existing.has(vector.rowid)) {
        insertBit.run(vector.rowid, vector.b, originById.get(vector.rowid) === 'prompt' ? 1 : 0);
      }
      insertInt8.run(vector.rowid, vector.i);
      processed += 1;
    }
    writeNumber(db, keys.bitCursor, nextCursor);
  });
  return { done: nextCursor >= until, processed };
}

/**
 * Delete one session's chunks whose byte offsets fall inside `ranges`
 * (half-open [start, end)), from all four tables, `limit` rows per transaction.
 */
export function purgeChunksInLineRanges(
  db: SqliteDatabase,
  hasBitTables: boolean,
  sessionId: string,
  ranges: Array<[start: number, end: number]>,
  limit = 500,
): UpgradeBatchResult {
  const select = db.prepare('SELECT rowid FROM chunks WHERE session_id = ? AND byte_offset >= ? AND byte_offset < ?');
  const rowids: number[] = [];
  for (const [start, end] of ranges) {
    for (const row of select.all(sessionId, start, end) as Array<{ rowid: number }>) rowids.push(row.rowid);
  }

  const tables = hasBitTables ? ['chunks_vec_bit', 'chunk_vec_i8', 'chunks_vec', 'chunks'] : ['chunks_vec', 'chunks'];
  for (let offset = 0; offset < rowids.length; offset += limit) {
    const batch = rowids.slice(offset, offset + limit);
    const placeholders = batch.map(() => '?').join(', ');
    const started = Date.now();
    inWriteTransaction(db, () => {
      for (const table of tables) db.prepare(`DELETE FROM ${table} WHERE rowid IN (${placeholders})`).run(...batch);
    });
    console.log(`[conversation-search] purge batch: ${batch.length} rows in ${Date.now() - started} ms`);
  }
  return { done: true, processed: rowids.length };
}

/** Indexed transcripts that still need the per-file queued-message rescan and blob purge. */
export function listFilesNeedingUpgrade(db: SqliteDatabase): string[] {
  return (db.prepare('SELECT file_path FROM file_cursors WHERE upgrade_version < 3').all() as Array<{ file_path: string }>)
    .map((row) => row.file_path);
}

export function markFileUpgraded(db: SqliteDatabase, filePath: string): void {
  db.prepare('UPDATE file_cursors SET upgrade_version = 3 WHERE file_path = ?').run(filePath);
}
