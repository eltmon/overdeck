/**
 * Search composer for discovered sessions (PAN-457).
 *
 * Three search strategies, composable:
 *   1. Structured filters → SQL AND composition via findDiscoveredSessions
 *   2. FTS5 full-text search → BM25 ranked matches via searchFts
 *   3. Semantic similarity → cosine distance over Float32 embeddings
 *
 * Strategy selection:
 *   - q only        → FTS5
 *   - similarTo only → semantic
 *   - filter only   → structured SQL
 *   - q + filter    → FTS5 then intersect with filter conditions
 *   - q + similarTo → FTS5 results re-ranked by semantic similarity
 *
 * Relative time strings ("7d", "1h", "today") are parsed to ISO timestamps
 * before passing to structured filters.
 */

import {
  findDiscoveredSessions,
  countDiscoveredSessions,
  countEmbeddedDiscoveredSessions,
  searchFtsSessions,
  countFtsSessions,
  loadEmbeddings,
  getEmbedding,
  topKCosine,
} from '../overdeck/discovered-sessions.js';
import type { DiscoveredSession, ConversationFilter } from '../overdeck/discovered-sessions.js';
import { embed } from './embeddings/providers.js';
import type { EmbeddingProviderName } from './embeddings/providers.js';
import { getConversationsConfig } from '../config-yaml.js';
import type { RuntimeConversationsConfig } from '../config-yaml.js';
import { Effect } from 'effect';

/**
 * PAN-3771: each word of q as a quoted FTS5 term (implicit AND), so ids like PAN-3771 and stray
 * punctuation never raise FTS5 syntax errors; '' when q has no words. PAN-6774: normalize to NFC
 * and keep combining marks (\p{M}) so a query decomposed into base letter + accent (NFD) still
 * matches a word stored precomposed, instead of splitting into separate unmatched terms.
 */
export function toSessionFtsQuery(q: string): string {
  const terms = q.normalize('NFC').match(/[\p{L}\p{M}\p{N}_-]+/gu) ?? [];
  return terms.map((term) => `"${term.replaceAll('"', '""')}"`).join(' ');
}

// ─── Types ────────────────────────────────────────────────────────────────────

export interface SearchQuery {
  /** Full-text query (FTS5 MATCH syntax) */
  q?: string;
  /** Session ID to find similar sessions for (semantic) */
  similarTo?: number;
  /** Free-text string to embed and use for semantic cosine-ranked search */
  semanticQuery?: string;
  /** Embedding provider for semanticQuery (defaults to config) */
  semanticProvider?: EmbeddingProviderName;
  /** Embedding model to use for semantic search */
  embeddingModel?: string;
  /** Structured filters (time fields accept relative strings like "7d") */
  filter?: RawFilter;
  /** Max results to return */
  limit?: number;
  /** Offset for pagination */
  offset?: number;
  /** Output format (for CLI callers) */
  format?: 'table' | 'json' | 'brief' | 'ids';
  /** Preloaded conversations config for dashboard callers */
  config?: RuntimeConversationsConfig;
}

/**
 * Like ConversationFilter but time fields accept relative strings.
 */
export interface RawFilter {
  workspacePath?: string;
  primaryModel?: string;
  managed?: boolean;
  unmanaged?: boolean;
  /** ISO timestamp OR relative string ("7d", "2h", "today", "yesterday", "1w") */
  since?: string;
  /** ISO timestamp OR relative string */
  before?: string;
  /** ISO timestamp OR relative string */
  after?: string;
  minCost?: number;
  maxCost?: number;
  minMessages?: number;
  tags?: string[];
  tools?: string[];
  files?: string[];
  issueId?: string;
  enriched?: boolean;
  notEnriched?: boolean;
  enrichmentLevel?: number;
}

export type SearchMode = 'filter' | 'fts' | 'semantic' | 'fts+filter' | 'semantic+fts';

export interface SearchResult {
  sessions: DiscoveredSession[];
  total: number;
  mode: SearchMode;
  durationMs: number;
}

const SEMANTIC_RERANK_FACTOR = 5;
const SEMANTIC_RERANK_MIN_CANDIDATES = 200;

// ─── Relative time parsing ────────────────────────────────────────────────────

const RELATIVE_PATTERN = /^(\d+)\s*(s|sec|second|seconds|m|min|minute|minutes|h|hr|hour|hours|d|day|days|w|week|weeks|mo|month|months)$/i;

/**
 * Parse a relative time string to an ISO timestamp.
 * Passthrough for ISO strings (starts with a digit followed by a date-like pattern,
 * or starts with 'Z', '-', or '+').
 *
 * Supported relative forms:
 *   - "7d" / "7 days" → 7 days ago
 *   - "24h" / "24 hours"
 *   - "30m" / "30 minutes"
 *   - "2w" / "2 weeks"
 *   - "1mo" / "1 month"
 *   - "today" → start of today (00:00:00 UTC)
 *   - "yesterday" → start of yesterday (00:00:00 UTC)
 */
export function parseRelativeTime(value: string, now: Date = new Date()): string {
  const trimmed = value.trim();

  // Pass through ISO 8601 formats
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) return trimmed;

  if (trimmed.toLowerCase() === 'today') {
    const d = new Date(now);
    d.setUTCHours(0, 0, 0, 0);
    return d.toISOString();
  }

  if (trimmed.toLowerCase() === 'yesterday') {
    const d = new Date(now);
    d.setUTCDate(d.getUTCDate() - 1);
    d.setUTCHours(0, 0, 0, 0);
    return d.toISOString();
  }

  const match = RELATIVE_PATTERN.exec(trimmed);
  if (!match) return trimmed; // Unknown — pass through

  const amount = parseInt(match[1], 10);
  const unit = match[2].toLowerCase();

  const ms = (() => {
    if (unit.startsWith('s')) return amount * 1_000;
    if (unit.startsWith('m') && !unit.startsWith('mo')) return amount * 60_000;
    if (unit.startsWith('h')) return amount * 3_600_000;
    if (unit.startsWith('d')) return amount * 86_400_000;
    if (unit.startsWith('w')) return amount * 7 * 86_400_000;
    if (unit.startsWith('mo')) return amount * 30 * 86_400_000;
    return 0;
  })();

  return new Date(now.getTime() - ms).toISOString();
}

// ─── Filter normalization ─────────────────────────────────────────────────────

function normalizeFilter(raw: RawFilter | undefined, limit: number | undefined, offset: number | undefined): ConversationFilter {
  if (!raw) return { limit, offset };
  const f: ConversationFilter = { ...raw, limit, offset };
  if (raw.since) f.since = parseRelativeTime(raw.since);
  if (raw.before) f.before = parseRelativeTime(raw.before);
  if (raw.after) f.after = parseRelativeTime(raw.after);
  return f;
}

/** PAN-3771/PAN-6774: catalog counts for an empty-result explanation, all scoped to the same filter. */
export function describeSearchScope(filter?: RawFilter): { total: number; enriched: number; embedded: number } {
  const scope = normalizeFilter(filter, undefined, undefined);
  return {
    total: countDiscoveredSessions(scope),
    enriched: countDiscoveredSessions({ ...scope, enriched: true }),
    embedded: countEmbeddedDiscoveredSessions(scope),
  };
}

// ─── Cosine similarity ────────────────────────────────────────────────────────

export function cosineSimilarity(a: Float32Array, b: Float32Array): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i] * b[i];
    normA += a[i] * a[i];
    normB += b[i] * b[i];
  }
  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  return denom === 0 ? 0 : dot / denom;
}

// ─── Search strategies ────────────────────────────────────────────────────────

/** The embedding provider a semantic query uses (PAN-6730: shared with the CLI's failure line). */
export function resolveSemanticProvider(
  config: Pick<RuntimeConversationsConfig, 'embeddingProvider'>,
  override?: EmbeddingProviderName,
): EmbeddingProviderName {
  return (override ?? config.embeddingProvider ?? 'openai') as EmbeddingProviderName;
}

// ─── Main search entry point ──────────────────────────────────────────────────

/**
 * Execute a search query against discovered sessions.
 *
 * Strategy dispatch:
 *  - No q, no similarTo → structured filter only
 *  - q only             → FTS5
 *  - similarTo only     → semantic
 *  - q + filter         → FTS5 + intersect with filter IDs
 *  - similarTo + q      → FTS5 re-ranked by semantic similarity
 */
export async function searchSessions(query: SearchQuery): Promise<SearchResult> {
  const start = Date.now();
  const limit = query.limit ?? 50;
  const offset = query.offset ?? 0;
  const config = query.config ?? await Effect.runPromise(getConversationsConfig());
  const embeddingModel = query.embeddingModel ?? config.embeddingModel ?? 'text-embedding-3-small';

  // ── Semantic free-text query path ─────────────────────────────────────────
  if (query.semanticQuery?.trim()) {
    const provider = resolveSemanticProvider(config, query.semanticProvider);
    const embedResult = await Effect.runPromise(embed(provider, {
      text: query.semanticQuery.trim(),
      model: embeddingModel,
      apiKey: provider === 'ollama' ? undefined : config.apiKeys?.[provider],
    }));
    const queryEmbedding = embedResult.embedding;
    const filter = normalizeFilter(query.filter, undefined, undefined);
    const ranked = topKCosine(queryEmbedding, embeddingModel, filter, limit, offset);
    return {
      sessions: ranked.results.map((x) => x.session),
      total: ranked.total,
      mode: 'semantic',
      durationMs: Date.now() - start,
    };
  }

  const hasQ = Boolean(query.q?.trim());
  const hasSimilarTo = query.similarTo != null;
  const hasFilter = query.filter != null && Object.keys(query.filter).length > 0;
  const ftsQuery = hasQ ? toSessionFtsQuery(query.q!) : '';

  if (hasQ && ftsQuery === '' && !hasSimilarTo) {
    return { sessions: [], total: 0, mode: hasFilter ? 'fts+filter' : 'fts', durationMs: Date.now() - start };
  }

  // ── Strategy 1: filter only ──────────────────────────────────────────────
  if (!hasQ && !hasSimilarTo) {
    const total = countDiscoveredSessions(normalizeFilter(query.filter, undefined, undefined));
    const filter = normalizeFilter(query.filter, limit, offset);
    const sessions = findDiscoveredSessions(filter);
    return {
      sessions,
      total,
      mode: 'filter',
      durationMs: Date.now() - start,
    };
  }

  // ── Strategy 2: FTS5 only or FTS5 + filter ───────────────────────────────
  if (hasQ && !hasSimilarTo) {
    let sessions: DiscoveredSession[];
    let total: number;
    if (hasFilter) {
      const filter = normalizeFilter(query.filter, undefined, undefined);
      sessions = searchFtsSessions(ftsQuery, filter, limit, offset);
      total = countFtsSessions(ftsQuery, filter);
    } else {
      sessions = searchFtsSessions(ftsQuery, {}, limit, offset);
      total = countFtsSessions(ftsQuery, {});
    }

    return {
      sessions,
      total,
      mode: hasFilter ? 'fts+filter' : 'fts',
      durationMs: Date.now() - start,
    };
  }

  // ── Strategy 3: semantic only ─────────────────────────────────────────────
  if (hasSimilarTo && !hasQ) {
    const refEmbedding = getEmbedding(query.similarTo!, embeddingModel);
    if (!refEmbedding) {
      return { sessions: [], total: 0, mode: 'semantic', durationMs: Date.now() - start };
    }
    const filter = normalizeFilter(query.filter, undefined, undefined);
    const ranked = topKCosine(refEmbedding, embeddingModel, filter, offset + limit + 1, 0);
    const filtered = ranked.results
      .map((x) => x.session)
      .filter((s) => s.id !== query.similarTo);
    const sessions = filtered.slice(offset, offset + limit);
    return {
      sessions,
      total: Math.max(0, ranked.total - 1),
      mode: 'semantic',
      durationMs: Date.now() - start,
    };
  }

  // ── Strategy 4: FTS + semantic re-ranking ─────────────────────────────────
  const refEmbedding = getEmbedding(query.similarTo!, embeddingModel);

  let candidates: DiscoveredSession[];
  let ftsTotal: number;
  if (hasFilter) {
    const filter = normalizeFilter(query.filter, undefined, undefined);
    ftsTotal = countFtsSessions(ftsQuery, filter);
    const candidateLimit = semanticRerankCandidateLimit(ftsTotal, limit, offset);
    candidates = searchFtsSessions(ftsQuery, filter, candidateLimit, 0);
  } else {
    ftsTotal = countFtsSessions(ftsQuery, {});
    const candidateLimit = semanticRerankCandidateLimit(ftsTotal, limit, offset);
    candidates = searchFtsSessions(ftsQuery, {}, candidateLimit, 0);
  }

  if (!refEmbedding || candidates.length === 0) {
    // Fall back to FTS order
    const sessions = candidates.slice(offset, offset + limit);
    return {
      sessions,
      total: ftsTotal,
      mode: 'semantic+fts',
      durationMs: Date.now() - start,
    };
  }

  // Re-rank FTS candidates by cosine similarity
  const embeddingMap = new Map(
    loadEmbeddings(embeddingModel, candidates.map((s) => s.id)).map((e) => [e.sessionId, e.embedding]),
  );
  const scored = candidates
    .map((s) => {
      const emb = embeddingMap.get(s.id);
      const score = emb ? cosineSimilarity(refEmbedding, emb) : 0;
      return { session: s, score };
    })
    .sort((a, b) => b.score - a.score);

  const sessions = scored.slice(offset, offset + limit).map((x) => x.session);
  return {
    sessions,
    total: ftsTotal,
    mode: 'semantic+fts',
    durationMs: Date.now() - start,
  };
}

function semanticCandidateWindow(limit: number, offset: number): number {
  return Math.max(offset + limit * SEMANTIC_RERANK_FACTOR, SEMANTIC_RERANK_MIN_CANDIDATES);
}

function semanticRerankCandidateLimit(total: number, limit: number, offset: number): number {
  return Math.min(total, semanticCandidateWindow(limit, offset));
}
