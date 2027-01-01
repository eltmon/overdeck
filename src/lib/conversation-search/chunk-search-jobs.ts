/**
 * Conversation chunk-search jobs (PAN-5447).
 *
 * The dashboard DB worker runs these on the `conversation-text` and
 * `conversation-vector` lanes so the BM25 scan, the vector search (two-stage
 * bit + int8 once the bit table is built, PAN-5850; the float scan when the
 * dimensions are not a multiple of 8), and the live-transcript filter never
 * block the dashboard main thread. The index-upgrade job (PAN-5850) runs on
 * the `long` lane, one bounded batch per job. The search-status stats job runs
 * on the `poll` lane from the same cached handle, so the 60 s status poll never
 * reopens the DB (PAN-6437). The dashboard watcher's index, prune and remove
 * jobs run on the serial `conversation-index` lane through the same handle and
 * one cached embedding provider (PAN-6437).
 * Vitest runs the same functions inline.
 *
 * Each worker thread keeps one read handle to `embeddings.db`, keyed by
 * `dbPath` and embedding dimensions. Opening the DB loads sqlite-vec and checks
 * the schema, so reusing the handle keeps every job to its query alone. An
 * unavailable open is never cached: the next job retries the open.
 */
import { stat } from 'node:fs/promises';

import { clearConfigCache, type NormalizedConversationSearchConfig } from '../config-yaml.js';

import {
  dimensionsForModel,
  openEmbeddingsDb,
  type ChunkSearchOrder,
  type ChunkSearchRow,
  type EmbeddingsDbHandle,
} from '../overdeck/conversations-search.js';
import { sessionIdFromPath } from './transcript-paths.js';
import { createConversationEmbeddingProvider, type ConversationEmbeddingProvider } from './embedding-provider.js';
import { indexConversationFile, pruneStaleIndexedSessions, type ConversationIndexResult } from './indexer.js';

export interface ChunkSearchDbRef {
  dbPath: string;
  model: string;
}

export type ChunkSearchJobResult<T> =
  | { available: true; value: T }
  | { available: false; reason: string };

let cached: { key: string; db: EmbeddingsDbHandle } | null = null;
let cachedProvider: { key: string; provider: ConversationEmbeddingProvider } | null = null;

/** The cached handle for `ref`, opening it on first use or on a key change. */
function openCached(ref: ChunkSearchDbRef): EmbeddingsDbHandle | { reason: string } {
  const dimensions = dimensionsForModel(ref.model);
  const key = `${ref.dbPath}\u0000${dimensions}`;
  if (cached?.key === key) return cached.db;
  closeChunkSearchHandles();
  const db = openEmbeddingsDb(ref.dbPath, dimensions);
  if (!db.available) {
    const reason = db.unavailableReason ?? 'embeddings DB unavailable';
    db.close();
    return { reason };
  }
  cached = { key, db };
  return db;
}

function unavailable(opened: EmbeddingsDbHandle | { reason: string }): opened is { reason: string } {
  return 'reason' in opened;
}

export function searchConversationBm25Job(
  input: ChunkSearchDbRef & { matchQuery: string; limit: number; order?: ChunkSearchOrder },
): ChunkSearchJobResult<ChunkSearchRow[]> {
  const db = openCached(input);
  if (unavailable(db)) return { available: false, reason: db.reason };
  return { available: true, value: db.searchBm25(input.matchQuery, input.limit, input.order) };
}

/** Search-index counters for the status poll, from the cached handle (PAN-6437; no reopen per poll). */
export function getConversationSearchStatsJob(input: ChunkSearchDbRef) {
  const db = openCached(input);
  if (unavailable(db)) {
    return { available: false as const, unavailableReason: db.reason, chunkCount: 0, indexedFileCount: 0, lastIndexedAt: null };
  }
  return { available: true as const, unavailableReason: undefined, ...db.getStats() };
}

/** The vector leg and the prompt vector leg from one job, or the bit backfill's progress (PAN-5850). */
export type VectorLegJobValue =
  | { state: 'ready'; rows: ChunkSearchRow[]; promptRows: ChunkSearchRow[] }
  | { state: 'building'; progressPercent: number };

export function searchConversationVectorJob(
  input: ChunkSearchDbRef & { embedding: Float32Array; limit: number; promptLimit?: number },
): ChunkSearchJobResult<VectorLegJobValue> {
  const db = openCached(input);
  if (unavailable(db)) return { available: false, reason: db.reason };
  if (db.vectorIndexState().kind === 'float-only') {
    return { available: true, value: { state: 'ready', rows: db.searchVector(input.embedding, input.limit), promptRows: [] } };
  }
  return {
    available: true,
    value: db.searchVectorTwoStage(input.embedding, { limit: input.limit, promptLimit: input.promptLimit ?? 0 }),
  };
}

/** One step of the background index upgrade (PAN-5850 WI-6). */
export type UpgradeIndexStep =
  | { step: 'origin' }
  | { step: 'bit' }
  | { step: 'purge-file'; filePath: string; sessionId: string; ranges: Array<[number, number]> }
  | { step: 'list-files' };

export interface UpgradeIndexJobValue {
  done: boolean;
  processed: number;
  /** `list-files` only: transcripts still awaiting the per-file rescan and purge. */
  files?: string[];
}

/**
 * Run one index-upgrade step: an origin or bit backfill batch, one file's blob
 * purge (then mark the file upgraded), or the list of files still to upgrade.
 */
export function upgradeConversationSearchIndexJob(
  input: ChunkSearchDbRef & UpgradeIndexStep,
): ChunkSearchJobResult<UpgradeIndexJobValue> {
  const db = openCached(input);
  if (unavailable(db)) return { available: false, reason: db.reason };
  switch (input.step) {
    case 'origin':
      return { available: true, value: db.backfillOriginBatch() };
    case 'bit':
      return { available: true, value: db.backfillBitBatch() };
    case 'purge-file': {
      const purged = db.purgeChunksInLineRanges(input.sessionId, input.ranges);
      db.markFileUpgraded(input.filePath);
      return { available: true, value: purged };
    }
    case 'list-files':
      return { available: true, value: { done: true, processed: 0, files: db.listFilesNeedingUpgrade() } };
  }
}

/** A session of the index and the absolute path of its transcript. */
export interface LiveConversationSession {
  sessionId: string;
  filePath: string;
}

/**
 * The sessions whose transcript still exists on disk, in input order,
 * de-duplicated. Index pruning lags behind file deletion (and only runs on full
 * passes), so without this the palette can surface a session whose JSONL is
 * already gone — opening it 404s. Cursor paths are the absolute paths the
 * indexer wrote, so the stat is exact.
 */
export async function filterLiveConversationSessionsJob(
  input: ChunkSearchDbRef & { sessionIds: string[] },
): Promise<ChunkSearchJobResult<LiveConversationSession[]>> {
  const db = openCached(input);
  if (unavailable(db)) return { available: false, reason: db.reason };

  const pathBySessionId = new Map<string, string>();
  for (const filePath of db.listFileCursors()) {
    pathBySessionId.set(sessionIdFromPath(filePath), filePath);
  }
  const uniqueIds = [...new Set(input.sessionIds)];
  const liveByPath = new Map<string, Promise<boolean>>();
  const live = await Promise.all(
    uniqueIds.map((sessionId) => {
      const filePath = pathBySessionId.get(sessionId);
      if (!filePath) return false;
      let pending = liveByPath.get(filePath);
      if (!pending) {
        pending = stat(filePath).then(() => true, () => false);
        liveByPath.set(filePath, pending);
      }
      return pending;
    }),
  );
  return {
    available: true,
    value: uniqueIds.filter((_, index) => live[index]).map((sessionId) => ({ sessionId, filePath: pathBySessionId.get(sessionId)! })),
  };
}

/** The cached embedding provider for `config` and watcher generation; a disabled provider is never cached. */
function providerFor(config: NormalizedConversationSearchConfig, providerGeneration = 0): ConversationEmbeddingProvider {
  const key = JSON.stringify([config.provider, config.model, config.apiKeyRef ?? null, providerGeneration]);
  if (cachedProvider?.key === key) return cachedProvider.provider;
  // PAN-6733: this worker's config cache can be up to 1 s stale; a new generation must read the saved key.
  clearConfigCache();
  const provider = createConversationEmbeddingProvider({ config });
  cachedProvider = provider.enabled ? { key, provider } : null;
  return provider;
}

export interface ConversationIndexFileJobInput {
  filePath: string;
  config: NormalizedConversationSearchConfig;
  modifiedSince?: number;
  /** PAN-6461: one value per watcher instance, so a restarted watcher never reuses a provider holding an old API key. */
  providerGeneration?: number;
}

/** Index one transcript through the cached handle and provider (the watcher's per-file job, PAN-6437). */
export async function indexConversationFileJob(input: ConversationIndexFileJobInput): Promise<ConversationIndexResult> {
  const db = openCached({ dbPath: input.config.dbPath, model: input.config.model });
  if (unavailable(db)) {
    return { filesScanned: 1, filesIndexed: 0, chunksIndexed: 0, chunksSkipped: 0, sessionsPruned: 0, errors: [], disabled: true, unavailableReason: db.reason };
  }
  return indexConversationFile({
    filePath: input.filePath,
    config: input.config,
    modifiedSince: input.modifiedSince,
    db,
    provider: providerFor(input.config, input.providerGeneration),
  });
}

/**
 * Drop index rows whose transcript is gone. Also returns the given files that have
 * no cursor, which no run has indexed yet (PAN-2649); an empty file has nothing to index.
 */
export async function pruneConversationSearchSessionsJob(
  input: ChunkSearchDbRef & { files: string[] },
): Promise<ChunkSearchJobResult<{ pruned: number; withoutCursor: string[] }>> {
  const db = openCached(input);
  if (unavailable(db)) return { available: false, reason: db.reason };
  const pruned = await pruneStaleIndexedSessions(db, input.files);
  const cursors = new Set(db.listFileCursors());
  const withoutCursor: string[] = [];
  for (const file of input.files) {
    if (!cursors.has(file) && await stat(file).then(({ size }) => size > 0, () => false)) withoutCursor.push(file);
  }
  return { available: true, value: { pruned, withoutCursor } };
}

/** Forget one deleted transcript: its cursor and its session's chunks, in one transaction. */
export function removeConversationSearchFileJob(input: { filePath: string; config: NormalizedConversationSearchConfig }): void {
  const db = openCached({ dbPath: input.config.dbPath, model: input.config.model });
  if (unavailable(db)) return;
  db.runInTransaction(() => {
    db.deleteCursor(input.filePath);
    db.deleteSession(sessionIdFromPath(input.filePath));
  });
}

/** Close and forget the cached `embeddings.db` handle and embedding provider. */
export function closeChunkSearchHandles(): void {
  cached?.db.close();
  cached = null;
  cachedProvider = null;
}
