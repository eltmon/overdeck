/**
 * Palette conversation chunk search (PAN-5447).
 *
 * The BM25 scan, the sqlite-vec vector scan and the live-transcript filter run
 * on the dashboard DB worker's serial `conversation-text` and
 * `conversation-vector` lanes, never on the main thread. The query embedding
 * stays here (async network I/O) and runs alongside BM25. Every slow leg has a
 * deadline counted from submission; a leg that misses it contributes nothing
 * and the search returns what the other legs found. The request signal aborts
 * the whole search: waiting jobs are dropped and no health outcome is recorded.
 */
import { getConversationSearchConfig, type NormalizedConversationSearchConfig } from '../../../lib/config-yaml.js';
import { closeChunkSearchHandles, type ChunkSearchJobResult, type LiveConversationSession } from '../../../lib/conversation-search/chunk-search-jobs.js';
import { conversationEmbeddingKeyFingerprint, createConversationEmbeddingProvider, type ConversationEmbeddingProvider } from '../../../lib/conversation-search/embedding-provider.js';
import { recordConversationSearchFailure, recordConversationSearchSuccess } from '../../../lib/conversation-search/health.js';
import {
  appendRecentRows,
  rankConversationSearch,
  type ConversationSearchHit,
  type ConversationSemanticStatus,
  type RankedChunkRow,
  type VectorLegResult,
} from '../../../lib/conversation-search/ranker.js';
import { isClaudeSessionId } from '../../../lib/conversation-search/transcript-paths.js';
import { runDashboardDbJob, type DashboardDbOperation } from './dashboard-db-task.js';

/** Budget for each BM25 / vector leg, counted from submission so queue wait counts. */
export const CHUNK_SCAN_DEADLINE_MS = 4_000;
/** Budget for the live-transcript filter; on a miss the Claude hits are returned unfiltered. */
export const LIVE_FILTER_DEADLINE_MS = 2_000;
/** Prompt vector leg size: prompt chunks only, from the same vector job (PAN-5850). */
export const PROMPT_VECTOR_LIMIT = 50;

/** Hits plus what happened to the semantic legs for this query (PAN-5850 FR-12). */
export interface ConversationChunkSearchResult {
  hits: ConversationSearchHit[];
  semantic: ConversationSemanticStatus;
  /** More conversations may match: the newest-match query was full, or a leg did not answer (PAN-2649 D-10). */
  capped: boolean;
}

const SEMANTIC_OFF: ConversationSemanticStatus = { state: 'off' };

interface ConversationSearchServiceHandle {
  signature: string;
  provider: ConversationEmbeddingProvider;
}

let activeHandle: ConversationSearchServiceHandle | null = null;

class ChunkLegDeadlineError extends Error {
  constructor(readonly operation: DashboardDbOperation, readonly deadlineMs: number) {
    super(`${operation} exceeded ${deadlineMs} ms`);
    this.name = 'ChunkLegDeadlineError';
  }
}

/** Marker: the embeddings DB cannot open; the search returns [] and records nothing. */
class EmbeddingsDbUnavailable extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'EmbeddingsDbUnavailable';
  }
}

function signatureForConfig(config: NormalizedConversationSearchConfig): string {
  return JSON.stringify({
    enabled: config.enabled,
    provider: config.provider,
    model: config.model,
    apiKeyRef: config.apiKeyRef ?? null,
    dbPath: config.dbPath,
    keyFingerprint: conversationEmbeddingKeyFingerprint(config),
  });
}

/** The handle, or why there is none. */
function getHandle(config: NormalizedConversationSearchConfig): ConversationSearchServiceHandle | { off: ConversationSemanticStatus } {
  if (!config.enabled) {
    closeConversationSearchService();
    return { off: SEMANTIC_OFF };
  }

  const signature = signatureForConfig(config);
  if (activeHandle?.signature === signature) return activeHandle;

  closeConversationSearchService();
  const provider = createConversationEmbeddingProvider({ config });
  if (!provider.enabled) return { off: provider.unavailableKind ? { state: 'off', reason: provider.unavailableKind } : SEMANTIC_OFF };

  activeHandle = { signature, provider };
  return activeHandle;
}

export function closeConversationSearchService(): void {
  activeHandle = null;
  // Closes the Vitest inline cache; production worker handles die with the process.
  closeChunkSearchHandles();
}

/**
 * Run one leg on the DB worker under a deadline. Returns `{ deadline: true }`
 * when the deadline fires first; rethrows everything else, including the
 * request signal's abort reason.
 */
async function runLeg<T>(
  operation: DashboardDbOperation,
  payload: unknown,
  deadlineMs: number,
  signal: AbortSignal | undefined,
): Promise<ChunkSearchJobResult<T> | { deadline: true }> {
  const deadline = new AbortController();
  const timer = setTimeout(() => deadline.abort(new ChunkLegDeadlineError(operation, deadlineMs)), deadlineMs);
  const combined = signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal;
  try {
    return await runDashboardDbJob<ChunkSearchJobResult<T>>(operation, payload, undefined, { signal: combined });
  } catch (error) {
    if (error instanceof ChunkLegDeadlineError && !signal?.aborted) {
      console.warn(`[conversation-search] ${operation} exceeded ${deadlineMs} ms; continuing without it`);
      return { deadline: true };
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** The rows of one keyword scan; null when it missed its deadline. */
async function runScanLeg(
  operation: 'searchConversationBm25',
  payload: unknown,
  signal: AbortSignal | undefined,
): Promise<RankedChunkRow[] | null> {
  const result = await runLeg<RankedChunkRow[]>(operation, payload, CHUNK_SCAN_DEADLINE_MS, signal);
  if ('deadline' in result) return null;
  if (!result.available) throw new EmbeddingsDbUnavailable(result.reason);
  return result.value;
}

/** The vector and prompt vector legs from one job; a missed deadline reports `timed-out`. */
async function runVectorLeg(payload: unknown, signal: AbortSignal | undefined): Promise<VectorLegResult> {
  const result = await runLeg<Exclude<VectorLegResult, { state: 'timed-out' }>>('searchConversationVector', payload, CHUNK_SCAN_DEADLINE_MS, signal);
  if ('deadline' in result) return { state: 'timed-out' };
  if (!result.available) throw new EmbeddingsDbUnavailable(result.reason);
  return result.value;
}

/**
 * Keep hits whose transcript still exists, each with its path. On a deadline keep the hits of
 * Claude Code, Muse and Prime Agent, whose ids are UUIDs and open without a path.
 */
async function filterLiveHits(
  config: NormalizedConversationSearchConfig,
  hits: ConversationSearchHit[],
  signal: AbortSignal | undefined,
): Promise<{ hits: ConversationSearchHit[]; timedOut: boolean }> {
  if (hits.length === 0) return { hits, timedOut: false };
  const sessionIds = [...new Set(hits.map((hit) => hit.sessionId))];
  const result = await runLeg<LiveConversationSession[]>(
    'filterLiveConversationSessions',
    { dbPath: config.dbPath, model: config.model, sessionIds },
    LIVE_FILTER_DEADLINE_MS,
    signal,
  );
  if ('deadline' in result) {
    return { hits: hits.filter((hit) => hit.parentSessionId || isClaudeSessionId(hit.sessionId)), timedOut: true };
  }
  if (!result.available) throw new EmbeddingsDbUnavailable(result.reason);
  const pathOf = new Map(result.value.map(({ sessionId, filePath }) => [sessionId, filePath]));
  const live = hits.flatMap((hit) => {
    const filePath = pathOf.get(hit.sessionId);
    return filePath ? [{ ...hit, filePath }] : [];
  });
  return { hits: live, timedOut: false };
}

export async function searchConversationChunks(input: {
  rawQuery: string;
  matchQuery: string;
  limit: number;
  candidateLimit?: number;
  config?: NormalizedConversationSearchConfig;
  signal?: AbortSignal;
}): Promise<ConversationChunkSearchResult> {
  const { signal } = input;
  signal?.throwIfAborted();
  const config = input.config ?? getConversationSearchConfig();
  const handle = getHandle(config);
  if ('off' in handle) return { hits: [], semantic: handle.off, capped: false };
  const dbRef = { dbPath: config.dbPath, model: config.model };
  let capped = false;
  const recentLimit = input.candidateLimit ?? input.limit;

  try {
    // The relevance scan's own `store.searchBm25` call is itself deferred by
    // one microtask inside rankConversationSearch (`Promise.resolve().then(...)`).
    // Calling rankConversationSearch first, then deferring the recent leg's
    // runScanLeg call by one more microtask, puts the relevance BM25 job on
    // the shared `conversation-text` lane ahead of the best-effort recent
    // job — the recent scan must never consume the relevance scan's deadline
    // budget by queueing in front of it (PAN-5677; CodeRabbit PR #5678,
    // thread 4720777472). The recent leg is still caught at creation (H2): a
    // relevance-path failure must not leave it unobserved.
    const searchPromise = rankConversationSearch({
      query: input.rawQuery,
      limit: input.limit,
      candidateLimit: input.candidateLimit,
      store: {
        searchBm25: async (_query, candidateLimit) => {
          const rows = await runScanLeg('searchConversationBm25', { ...dbRef, matchQuery: input.matchQuery, limit: candidateLimit }, signal);
          if (!rows) capped = true;
          return rows ?? [];
        },
        searchVector: (embedding, candidateLimit) => runVectorLeg(
          { ...dbRef, embedding, limit: candidateLimit, promptLimit: PROMPT_VECTOR_LIMIT },
          signal,
        ),
      },
      provider: handle.provider,
      signal,
      // PAN-3771: a failed query embedding must not read as "no results"; the
      // banner or the Settings card shows the reason while BM25 + title rows still return.
      onEmbedFailure: recordConversationSearchFailure,
      onEmbedSuccess: () => recordConversationSearchSuccess({ embedded: true }),
    });

    // The newest match of each session, for both sorts (PAN-2649 D-7): the relevance scan returns passages, and a few
    // long conversations can fill it.
    const recentLeg: Promise<RankedChunkRow[]> = Promise.resolve().then(async () => {
      const rows = await runScanLeg('searchConversationBm25', { ...dbRef, matchQuery: input.matchQuery, limit: recentLimit, order: 'recent' }, signal);
      if (!rows || rows.length >= recentLimit) capped = true;
      return rows ?? [];
    }).catch((error: unknown) => {
      capped = true;
      if (!signal?.aborted) console.warn('[conversation-search] recent leg failed; using relevance results only:', error);
      return [];
    });

    const { hits, semantic } = await searchPromise;
    const pool = appendRecentRows({ hits, recentRows: await recentLeg, query: input.rawQuery });
    const live = await filterLiveHits(config, pool, signal);
    return { hits: live.hits, semantic, capped: capped || live.timedOut || semantic.state === 'dropped' || semantic.state === 'building' };
  } catch (error) {
    if (signal?.aborted) throw signal.reason;
    if (error instanceof EmbeddingsDbUnavailable) return { hits: [], semantic: SEMANTIC_OFF, capped: true };
    // PAN-3771: record any other failure so the dashboard can show it.
    recordConversationSearchFailure(error);
    console.error('[conversation-search] service search failed:', error);
    return { hits: [], semantic: SEMANTIC_OFF, capped: true };
  }
}
