import { promises as fs } from 'node:fs';
import { basename, join } from 'node:path';

import { getConversationSearchConfig, type NormalizedConversationSearchConfig } from '../config-yaml.js';
import { getOverdeckHome } from '../paths.js';
import { claudeProjectsRoot, encodeClaudeProjectDir } from '../runtimes/storage/claude-code.js';
import { dimensionsForModel, openEmbeddingsDb, type EmbeddingsDbHandle } from '../overdeck/conversations-search.js';
import {
  chunkJsonlLine,
  getLastCompleteJsonlOffset,
  readCompleteJsonlLines,
  type ConversationChunkRecord,
} from './chunker.js';
import { chunkTranscript, planTranscriptIndex } from './transcript-messages.js';
import { parentSessionIdFromPath, projectIdFromPath, sessionIdFromPath } from './transcript-paths.js';
import { createConversationEmbeddingProvider, type ConversationEmbeddingCostEstimate, type ConversationEmbeddingProvider } from './embedding-provider.js';

export interface ConversationIndexProgress {
  filesScanned: number;
  filesIndexed: number;
  chunksIndexed: number;
  currentFile?: string;
  /** Absolute path of currentFile (PAN-5930). */
  currentPath?: string;
}

export interface ConversationIndexerOptions {
  config?: NormalizedConversationSearchConfig;
  db?: EmbeddingsDbHandle;
  provider?: ConversationEmbeddingProvider;
  roots?: string[];
  now?: () => string;
  signal?: AbortSignal;
  /**
   * Epoch ms. When set, a transcript whose mtime is older is skipped from its
   * stat alone, before the cursor lookup or any content read. The watcher's
   * catch-up after a restart uses it to index only what changed while the
   * watcher was down (PAN-3915).
   */
  modifiedSince?: number;
  /** Invoked once per file (before it is embedded) and once at completion, for live progress UIs. */
  onProgress?: (progress: ConversationIndexProgress) => void;
}

export interface IndexConversationFileOptions extends ConversationIndexerOptions {
  filePath: string;
  sessionId?: string;
  projectId?: string;
  fullReindex?: boolean;
  batchSize?: number;
}

export interface ConversationIndexResult {
  filesScanned: number;
  filesIndexed: number;
  chunksIndexed: number;
  chunksSkipped: number;
  sessionsPruned: number;
  errors: Array<{ filePath: string; message: string }>;
  disabled: boolean;
  unavailableReason?: string;
}

const EMPTY_RESULT: ConversationIndexResult = {
  filesScanned: 0,
  filesIndexed: 0,
  chunksIndexed: 0,
  chunksSkipped: 0,
  sessionsPruned: 0,
  errors: [],
  disabled: false,
};

const DEFAULT_EMBED_BATCH_SIZE = 64;
/** The chunker's default window and overlap, for chunkJsonlLine in the upgrade scan. */
const UPGRADE_SCAN_MAX_TOKENS = 512;
const UPGRADE_SCAN_OVERLAP_TOKENS = 64;
const BLOB_LINE_PREFIX = Buffer.from('{"type":"api-request-blob"');
const QUEUED_COMMAND_MARKER = '"queued_command"';

export interface ConversationUpgradeScanResult {
  /** [start, end) byte ranges of the file's api-request-blob lines, below its cursor. */
  blobRanges: Array<[number, number]>;
  queuedChunksIndexed: number;
}

export async function indexConversationSearch(
  options: ConversationIndexerOptions = {},
): Promise<ConversationIndexResult> {
  const config = options.config ?? getConversationSearchConfig();
  if (!config.enabled) return { ...EMPTY_RESULT, disabled: true, unavailableReason: 'conversationSearch is disabled' };
  const provider = options.provider ?? createConversationEmbeddingProvider({ config });
  if (!provider.enabled) return { ...EMPTY_RESULT, disabled: true, unavailableReason: provider.unavailableReason ?? 'embedding provider unavailable' };

  throwIfAborted(options.signal);
  const files = await discoverConversationJsonlFiles(options.roots ?? defaultConversationRoots(), options.signal);

  const owned = openIndexerResources(config, { ...options, provider });
  if (!owned.db.available) {
    owned.close();
    return {
      ...EMPTY_RESULT,
      filesScanned: files.length,
      errors: [],
      disabled: true,
      unavailableReason: owned.db.unavailableReason ?? 'embeddings DB unavailable',
    };
  }

  try {
    return await runConversationSweep({
      files,
      signal: options.signal,
      onProgress: options.onProgress,
      runners: {
        prune: async (sweepFiles) => ({ pruned: await pruneStaleIndexedSessions(owned.db, sweepFiles) }),
        indexFile: (filePath) => indexConversationFile({ ...options, config, db: owned.db, provider: owned.provider, filePath }),
      },
    });
  } finally {
    owned.close();
  }
}

export interface ConversationSweepRunners {
  /** Prune stale sessions; return the pruned count, or why the DB is unavailable. */
  prune(files: string[]): Promise<{ pruned: number } | { unavailableReason: string }>;
  indexFile(filePath: string): Promise<ConversationIndexResult>;
}

/**
 * The sweep loop shared by indexConversationSearch and the dashboard watcher
 * (PAN-6437): prune once, then index each file in order with a progress call
 * before each one and one at the end. A disabled file result stops the sweep.
 */
export async function runConversationSweep(input: {
  files: string[];
  signal?: AbortSignal;
  onProgress?: (progress: ConversationIndexProgress) => void;
  runners: ConversationSweepRunners;
}): Promise<ConversationIndexResult> {
  const { files, signal, onProgress, runners } = input;
  const result: ConversationIndexResult = { ...EMPTY_RESULT, filesScanned: files.length, errors: [] };

  const pruneResult = await runners.prune(files);
  if ('unavailableReason' in pruneResult) return { ...result, disabled: true, unavailableReason: pruneResult.unavailableReason };
  result.sessionsPruned = pruneResult.pruned;

  let processed = 0;
  for (const filePath of files) {
    throwIfAborted(signal);
    onProgress?.({ filesScanned: files.length, filesIndexed: processed, chunksIndexed: result.chunksIndexed, currentFile: basename(filePath), currentPath: filePath });
    const fileResult = await runners.indexFile(filePath);
    if (fileResult.disabled) return { ...result, disabled: true, unavailableReason: fileResult.unavailableReason };
    result.filesIndexed += fileResult.filesIndexed;
    result.chunksIndexed += fileResult.chunksIndexed;
    result.chunksSkipped += fileResult.chunksSkipped;
    result.errors.push(...fileResult.errors);
    processed += 1;
  }
  onProgress?.({ filesScanned: files.length, filesIndexed: processed, chunksIndexed: result.chunksIndexed });
  return result;
}

export async function fullReindexConversationSearch(
  options: ConversationIndexerOptions = {},
): Promise<ConversationIndexResult> {
  const config = options.config ?? getConversationSearchConfig();
  if (!config.enabled) return { ...EMPTY_RESULT, disabled: true, unavailableReason: 'conversationSearch is disabled' };
  const provider = options.provider ?? createConversationEmbeddingProvider({ config });
  if (!provider.enabled) return { ...EMPTY_RESULT, disabled: true, unavailableReason: provider.unavailableReason ?? 'embedding provider unavailable' };

  throwIfAborted(options.signal);
  const files = await discoverConversationJsonlFiles(options.roots ?? defaultConversationRoots(), options.signal);
  const db = options.db ?? openEmbeddingsDb(config.dbPath, dimensionsForModel(config.model));
  try {
    if (!db.available) {
      return {
        ...EMPTY_RESULT,
        filesScanned: files.length,
        disabled: true,
        unavailableReason: db.unavailableReason ?? 'embeddings DB unavailable',
      };
    }
    throwIfAborted(options.signal);
    db.runInTransaction(() => {
      for (const filePath of files) db.setCursor(filePath, 0);
    });
  } finally {
    if (!options.db) db.close();
  }
  return indexConversationSearch(options);
}

export interface ConversationReindexCostEstimate extends ConversationEmbeddingCostEstimate {
  filesScanned: number;
  chunksEstimated: number;
  disabled: boolean;
  unavailableReason?: string;
}

export async function estimateFullReindexConversationSearchCost(
  options: ConversationIndexerOptions = {},
): Promise<ConversationReindexCostEstimate> {
  const config = options.config ?? getConversationSearchConfig();
  const provider = options.provider ?? createConversationEmbeddingProvider({ config });
  const empty = provider.estimateCost([]);
  if (!config.enabled) {
    return { ...empty, filesScanned: 0, chunksEstimated: 0, disabled: true, unavailableReason: 'conversationSearch is disabled' };
  }
  if (!provider.enabled) {
    return { ...empty, filesScanned: 0, chunksEstimated: 0, disabled: true, unavailableReason: provider.unavailableReason ?? 'embedding provider unavailable' };
  }

  throwIfAborted(options.signal);
  const files = await discoverConversationJsonlFiles(options.roots ?? defaultConversationRoots(), options.signal);
  let tokenCount = 0;
  let estimatedUsd = 0;
  let chunksEstimated = 0;
  let filesScanned = 0;
  for (const filePath of files) {
    try {
      const plan = await planTranscriptIndex(filePath, options.signal);
      if (plan.internal || isExcludedProjectDir(plan.projectId)) continue;
      for await (const chunk of chunkTranscript({ filePath, plan, fromOffset: 0, signal: options.signal })) {
        const estimate = provider.estimateCost([chunk.text]);
        tokenCount += estimate.tokenCount;
        estimatedUsd += estimate.estimatedUsd;
        chunksEstimated += 1;
      }
      filesScanned += 1;
    } catch {
      // Skip files that fail to parse (malformed JSONL, permission errors, etc.)
    }
  }
  return { ...empty, tokenCount, estimatedUsd, filesScanned, chunksEstimated, disabled: false };
}

export async function indexConversationFile(
  options: IndexConversationFileOptions,
): Promise<ConversationIndexResult> {
  const config = options.config ?? getConversationSearchConfig();
  if (!config.enabled) return { ...EMPTY_RESULT, disabled: true, unavailableReason: 'conversationSearch is disabled' };
  // Enforced here rather than only in the directory sweep: the file watcher
  // indexes each new transcript directly as it appears, so a sweep-only
  // exclusion would still admit every background AI spawn between restarts.
  if (isExcludedProjectDir(projectIdFromPath(options.filePath))) {
    return { ...EMPTY_RESULT, filesScanned: 1, chunksSkipped: 1 };
  }

  const owned = openIndexerResources(config, options);
  const result: ConversationIndexResult = { ...EMPTY_RESULT, filesScanned: 1, errors: [] };
  if (!owned.provider.enabled) {
    owned.close();
    return { ...result, disabled: true, unavailableReason: owned.provider.unavailableReason ?? 'embedding provider unavailable' };
  }
  if (!owned.db.available) {
    owned.close();
    return { ...result, disabled: true, unavailableReason: owned.db.unavailableReason ?? 'embeddings DB unavailable' };
  }

  try {
    throwIfAborted(options.signal);
    const stat = await fs.stat(options.filePath);
    if (options.modifiedSince != null && stat.mtimeMs < options.modifiedSince) {
      result.chunksSkipped += 1;
      return result;
    }
    const fromOffset = options.fullReindex ? 0 : owned.db.getCursor(options.filePath);
    if (fromOffset >= stat.size) {
      result.chunksSkipped += 1;
      return result;
    }

    const plan = await planTranscriptIndex(options.filePath, options.signal);
    if (plan.internal || isExcludedProjectDir(plan.projectId)) {
      // The cursor at the end keeps later sweeps from reading the file again (PAN-2649 D-4).
      owned.db.setCursor(options.filePath, stat.size);
      result.chunksSkipped += 1;
      return result;
    }

    const lastCompleteOffset = await getLastCompleteJsonlOffset(options.filePath, fromOffset, stat.size, options.signal);
    if (lastCompleteOffset <= fromOffset) {
      result.chunksSkipped += 1;
      return result;
    }

    const batchSize = Math.max(1, options.batchSize ?? DEFAULT_EMBED_BATCH_SIZE);
    let batch: ConversationChunkRecord[] = [];
    let lastChunk: ConversationChunkRecord | undefined;
    for await (const chunk of chunkTranscript({
      filePath: options.filePath,
      plan: { kind: plan.kind, sessionId: options.sessionId ?? plan.sessionId, projectId: options.projectId ?? plan.projectId },
      fromOffset,
      toOffset: stat.size,
      signal: options.signal,
    })) {
      lastChunk = chunk;
      batch.push(chunk);
      if (batch.length >= batchSize) {
        throwIfAborted(options.signal);
        await indexBatch({ batch, db: owned.db, provider: owned.provider, filePath: options.filePath, now: options.now, result, signal: options.signal });
        batch = [];
      }
    }

    if (batch.length > 0) {
      throwIfAborted(options.signal);
      await indexBatch({ batch, db: owned.db, provider: owned.provider, filePath: options.filePath, now: options.now, result, signal: options.signal });
    }

    if (result.chunksIndexed === 0) {
      result.chunksSkipped += 1;
    }
    // An ACP answer that can still grow holds the cursor at its first line, so the next run replaces its rows.
    const openAnswer = lastChunk !== undefined && lastChunk.sourceLineEndOffset <= lastChunk.byteOffset;
    owned.db.setCursor(options.filePath, openAnswer ? lastChunk!.sourceLineEndOffset : lastCompleteOffset);
    result.filesIndexed = result.chunksIndexed > 0 ? 1 : 0;
    return result;
  } catch (error) {
    if (isAbortError(error)) throw error;
    // PAN-3915: a transcript deleted while it was being indexed is a prune, not
    // an indexing failure; the watcher's unlink handler drops its chunks.
    if (isMissingFileError(error)) {
      result.chunksSkipped += 1;
      return result;
    }
    result.errors.push({ filePath: options.filePath, message: error instanceof Error ? error.message : String(error) });
    return result;
  } finally {
    owned.close();
  }
}

function isMissingFileError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as NodeJS.ErrnoException).code === 'ENOENT';
}

/**
 * Index-upgrade rescan of one transcript (PAN-5850 WI-5). Reads the file up to
 * its cursor, because later bytes are left to the normal indexer. It returns
 * the byte ranges of its api-request-blob lines, for the purge, and indexes the
 * queued (mid-turn) messages that the chunker used to skip. The cursor never
 * moves. A missing file returns empty results.
 */
export async function scanConversationFileForUpgrade(options: {
  filePath: string;
  config?: NormalizedConversationSearchConfig;
  db?: EmbeddingsDbHandle;
  provider?: ConversationEmbeddingProvider;
  signal?: AbortSignal;
  now?: () => string;
}): Promise<ConversationUpgradeScanResult> {
  const config = options.config ?? getConversationSearchConfig();
  const owned = openIndexerResources(config, options);
  const blobRanges: Array<[number, number]> = [];
  const result: ConversationIndexResult = { ...EMPTY_RESULT, errors: [] };
  try {
    if (!owned.db.available) throw new Error(owned.db.unavailableReason ?? 'embeddings DB unavailable');
    const toOffset = owned.db.getCursor(options.filePath);
    if (toOffset <= 0) return { blobRanges, queuedChunksIndexed: 0 };

    const ctx = {
      sessionId: sessionIdFromPath(options.filePath),
      projectId: projectIdFromPath(options.filePath),
      parentSessionId: parentSessionIdFromPath(options.filePath),
      maxTokens: UPGRADE_SCAN_MAX_TOKENS,
      overlapTokens: UPGRADE_SCAN_OVERLAP_TOKENS,
    };
    const queued: ConversationChunkRecord[] = [];
    for await (const line of readCompleteJsonlLines(options.filePath, 0, toOffset, options.signal)) {
      if (isBlobLine(line.bytes)) {
        blobRanges.push([line.byteOffset, line.lineEndOffset]);
      } else if (line.bytes.includes(QUEUED_COMMAND_MARKER)) {
        queued.push(...chunkJsonlLine(line, ctx));
      }
    }

    if (queued.length > 0 && !owned.provider.enabled) {
      // The purge must not run before the queued messages are indexed (FR-11).
      throw new Error(owned.provider.unavailableReason ?? 'embedding provider unavailable');
    }
    for (let start = 0; start < queued.length; start += DEFAULT_EMBED_BATCH_SIZE) {
      await indexBatch({
        batch: queued.slice(start, start + DEFAULT_EMBED_BATCH_SIZE),
        db: owned.db,
        provider: owned.provider,
        filePath: options.filePath,
        now: options.now,
        result,
        signal: options.signal,
        advanceCursor: false,
      });
    }
    return { blobRanges, queuedChunksIndexed: result.chunksIndexed };
  } catch (error) {
    if (isAbortError(error)) throw error;
    if (isMissingFileError(error)) return { blobRanges: [], queuedChunksIndexed: 0 };
    throw error;
  } finally {
    owned.close();
  }
}

/** A line whose JSON begins `{"type":"api-request-blob"`, after leading spaces; no parse needed. */
function isBlobLine(bytes: Buffer): boolean {
  let start = 0;
  while (start < bytes.length && (bytes[start] === 0x20 || bytes[start] === 0x09)) start += 1;
  return bytes.subarray(start, start + BLOB_LINE_PREFIX.length).equals(BLOB_LINE_PREFIX);
}

async function indexBatch(input: {
  batch: ConversationChunkRecord[];
  db: EmbeddingsDbHandle;
  provider: ConversationEmbeddingProvider;
  filePath: string;
  now?: () => string;
  result: ConversationIndexResult;
  signal?: AbortSignal;
  /** False for the upgrade rescan, so indexing an early queued message never rewinds the live cursor. */
  advanceCursor?: boolean;
}): Promise<void> {
  throwIfAborted(input.signal);
  const texts = input.batch.map((chunk) => chunk.text);
  const embedded = input.signal ? await input.provider.embed(texts, { signal: input.signal }) : await input.provider.embed(texts);
  const indexedAt = input.now?.() ?? new Date().toISOString();
  // PAN-6437: one transaction per batch (was 385 autocommits per 64 chunks). No await inside.
  input.db.runInTransaction(() => {
    input.batch.forEach((chunk, index) => {
      const { sourceLineEndOffset: _sourceLineEndOffset, ...insert } = chunk;
      const rowid = input.db.upsertChunk({ ...insert, origin: chunk.origin, indexedAt });
      const embedding = embedded.embeddings[index];
      if (embedding) input.db.upsertEmbedding(rowid, embedding, chunk.origin);
    });
    if (input.advanceCursor !== false) {
      const lastBatchOffset = Math.max(...input.batch.map((chunk) => chunk.sourceLineEndOffset));
      input.db.setCursor(input.filePath, lastBatchOffset);
    }
  });
  input.result.chunksIndexed += input.batch.length;
}

export async function discoverConversationJsonlFiles(roots: string[], signal?: AbortSignal): Promise<string[]> {
  const files: string[] = [];
  for (const root of roots) await collectJsonlFiles(root, files, signal);
  return files.sort();
}

/** The project dirs (without the excluded one) and transcripts directly in `root`; both empty when it cannot be read. */
export async function listConversationRoot(root: string): Promise<{ dirs: string[]; files: string[] }> {
  const entries = await fs.readdir(root, { withFileTypes: true }).catch(() => [] as import('node:fs').Dirent[]);
  return {
    dirs: entries.filter((entry) => entry.isDirectory() && !isExcludedProjectDir(entry.name)).map((entry) => join(root, entry.name)),
    files: entries.filter((entry) => entry.isFile() && entry.name.endsWith('.jsonl')).map((entry) => join(root, entry.name)),
  };
}

/**
 * Drop index rows whose JSONL transcript no longer exists on disk, or that live
 * in an excluded project dir. Without this, chunks and cursors outlive deleted
 * sessions forever and palette search surfaces hits that 404 when opened. Cursor
 * paths are absolute, so the check is exact; a session id still present in the
 * discovered set keeps its chunks (the file was moved or renamed, not deleted).
 * Excluded sessions are dropped unconditionally so an exclusion added after the
 * fact heals the index on the next run instead of needing manual DB surgery.
 */
export async function pruneStaleIndexedSessions(db: EmbeddingsDbHandle, files: string[]): Promise<number> {
  const liveSessionIds = new Set(files.map(sessionIdFromPath));
  let pruned = 0;
  for (const cursorPath of db.listFileCursors()) {
    const excluded = isExcludedProjectDir(projectIdFromPath(cursorPath));
    if (!excluded) {
      const exists = await fs.stat(cursorPath).then(() => true, () => false);
      if (exists) continue;
    }
    db.deleteCursor(cursorPath);
    if (!excluded && liveSessionIds.has(sessionIdFromPath(cursorPath))) continue;
    db.deleteSession(sessionIdFromPath(cursorPath));
    pruned += 1;
  }
  return pruned;
}

/**
 * Project dirs that must never enter the search index.
 *
 * Background AI utility spawns (conversation titles, summaries, TTS) run
 * `claude -p` from the empty scratch cwd `${OVERDECK_HOME}/tmp/background-ai`,
 * and Claude Code writes a transcript for every one of them. Those transcripts
 * are Overdeck's own prompts — each carrying verbatim excerpts of the real
 * conversation it was summarizing — so indexing them fills search with a
 * machine-made shadow copy of a conversation that belongs to no session any
 * surface can open.
 */
function isExcludedProjectDir(dirName: string): boolean {
  return dirName === encodeClaudeProjectDir(join(getOverdeckHome(), 'tmp', 'background-ai'));
}

async function collectJsonlFiles(dir: string, files: string[], signal?: AbortSignal): Promise<void> {
  throwIfAborted(signal);
  let entries: import('node:fs').Dirent[];
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    throwIfAborted(signal);
    if (entry.isDirectory()) {
      if (isExcludedProjectDir(entry.name)) continue;
      await collectJsonlFiles(path, files, signal);
    } else if (entry.isFile() && entry.name.endsWith('.jsonl')) files.push(path);
  }
}

function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw abortError();
}

function abortError(): Error {
  const error = new Error('Conversation search indexing aborted');
  error.name = 'AbortError';
  return error;
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && error.name === 'AbortError';
}

function openIndexerResources(config: NormalizedConversationSearchConfig, options: ConversationIndexerOptions) {
  const db = options.db ?? openEmbeddingsDb(config.dbPath, dimensionsForModel(config.model));
  const provider = options.provider ?? createConversationEmbeddingProvider({ config });
  return {
    db,
    provider,
    close: () => {
      if (!options.db) db.close();
    },
  };
}

function defaultConversationRoots(): string[] {
  return [claudeProjectsRoot()];
}

export { sessionIdFromPath } from './transcript-paths.js';
