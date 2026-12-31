/**
 * Palette route module — Ctrl+K unified search.
 *
 *   GET /api/palette/commands       → curated `pan` command catalog (static)
 *   GET /api/palette/search?q=&limit=&sort=relevance|recent&origin=mine|agents|all → memory FTS fanout plus conversation search
 *
 * Conversation search fuses BM25 + vector chunk hits with overdeck.db title
 * matches into one row per conversation (PAN-4358), banded into `title` >
 * `text` > `path` tiers so a conversation is findable by topic even when its
 * transcript never says the word, and path/tool-output noise ranks last.
 * Each conversation hit says who started it (`startedBy`, PAN-5849); `origin`
 * keeps only Mine (operator + unknown) or Agents (agent + pipeline) chunks and
 * title matches, before grouping.
 */

import type { RuntimeName } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { jsonResponse } from '../http-helpers.js';
import { listProjectsSync } from '../../../lib/projects.js';
import { runMemoryFtsStatement } from '../../../lib/memory/fts-db.js';
import { buildMatchQuery } from '../../../lib/memory/search.js';
import type { ConversationBatchLookupRow } from '../../../lib/overdeck/conversation-batch-lookup.js';
import { resolveConversationsForTranscripts } from '../../../lib/overdeck/conversation-transcript-lookup.js';
import { isManagedBotConversationName } from '../../../lib/overdeck/conversations.js';
import { searchConversationTitles, type TitleSearchMatch } from '../../../lib/overdeck/conversation-title-search.js';
import type { ConversationStartedBy } from '../../../lib/overdeck/conversation-started-by.js';
import type { ConversationSearchHit } from '../../../lib/conversation-search/ranker.js';
import { groupConversationHits, type ConversationIdentity, type ConversationSearchSort, type GroupedConversationHit } from '../../../lib/conversation-search/group-hits.js';
import { missingHarnesses } from '../../../lib/conversation-search/harness-coverage.js';
import { searchConversationChunks } from '../services/conversation-search-service.js';
import { getConversationSearchStatus } from '../services/conversation-search-status.js';
import { harnessOfTranscriptPath } from '../../../lib/conversation-search/transcript-paths.js';
import type { ConversationSemanticStatus } from '../../../lib/conversation-search/ranker.js';
import { toConversationIndexState, type ConversationIndexState } from '../../../lib/conversation-search/index-state.js';
import { isManagedBotSession, mayOpenManagedBotSessions } from '../managed-bot-chat-fence.js';
import { rejectUnauthorizedDashboardRequest, resolveRequestCredential } from './dashboard-auth.js';
import { validateOrigin } from './origin-validation.js';

// ─── Pan command catalog ──────────────────────────────────────────────────────
//
// Curated subset of top-level `pan <verb>` commands surfaced in the palette.
// Keep entries short; the palette filters by name/description/keywords. When
// adding/removing a top-level command (src/cli/index.ts or
// src/cli/command-groups.ts), update this list.

interface PanCommandEntry {
  name: string;
  description: string;
  group: string;
  keywords?: string[];
}

export const PAN_COMMANDS: PanCommandEntry[] = [
  // Orchestration / lifecycle
  { name: 'pan up', description: 'Start the Overdeck dashboard on port 3010', group: 'Orchestration', keywords: ['start', 'serve', 'dashboard'] },
  { name: 'pan down', description: 'Stop the Overdeck dashboard', group: 'Orchestration', keywords: ['stop', 'shutdown'] },
  { name: 'pan dev', description: 'Run dashboard in development mode (Vite HMR + tsx watch)', group: 'Orchestration', keywords: ['vite', 'hot', 'reload'] },
  { name: 'pan reload', description: 'Build then restart the dashboard only on success', group: 'Orchestration', keywords: ['rebuild', 'restart'] },
  { name: 'pan restart', description: 'Restart the dashboard (preserves sidecars)', group: 'Orchestration', keywords: ['bounce'] },
  { name: 'pan status', description: 'Show running agents and system health overview', group: 'Orchestration', keywords: ['overview', 'agents', 'list'] },
  { name: 'pan doctor', description: 'Check dependencies, configuration, and system health', group: 'Orchestration', keywords: ['health', 'check', 'diagnose'] },

  // Issue lifecycle
  { name: 'pan issues', description: 'List and triage work across connected trackers', group: 'Issues', keywords: ['list', 'tickets'] },
  { name: 'pan show <id>', description: 'Show agent state, work history, context, or health for an issue', group: 'Issues', keywords: ['inspect', 'detail'] },
  { name: 'pan triage', description: 'Triage backlog with priority + complexity heuristics', group: 'Issues' },
  { name: 'pan plan <id>', description: 'Plan an issue (interactive xBRIEF + tasks)', group: 'Issues', keywords: ['planning', 'xbrief'] },
  { name: 'pan plan <id> --auto', description: 'Plan an issue non-interactively (auto mode)', group: 'Issues', keywords: ['planning', 'auto'] },

  // Work agents
  { name: 'pan start <id>', description: 'Spawn a work agent for an issue in its own tmux session', group: 'Agents', keywords: ['spawn', 'run', 'work'] },
  { name: 'pan tell <id> <msg>', description: 'Send a message to a running agent (load-buffer + paste)', group: 'Agents', keywords: ['message', 'prompt'] },
  { name: 'pan kill <id>', description: 'Stop a running agent (workspace + branch preserved)', group: 'Agents', keywords: ['stop'] },
  { name: 'pan pause <id>', description: 'Persistently pause an agent and stop it if running', group: 'Agents' },
  { name: 'pan unpause <id>', description: 'Clear an agent pause gate without spawning', group: 'Agents' },
  { name: 'pan resume <id>', description: 'Resume a paused or stopped agent', group: 'Agents' },
  { name: 'pan recover [id]', description: 'Re-attach to an orphaned agent tmux session', group: 'Agents', keywords: ['attach', 'orphan'] },
  { name: 'pan sync-main <id>', description: 'Merge latest main into the feature branch for an active workspace', group: 'Agents', keywords: ['rebase', 'merge', 'main'] },
  { name: 'pan done <id>', description: 'Mark work complete and signal the review pipeline', group: 'Agents', keywords: ['complete', 'finish'] },
  { name: 'pan wipe <id>', description: 'Destructive reset to Todo (removes workspace, branches, tasks, status)', group: 'Agents', keywords: ['destroy', 'reset', 'danger'] },

  // Review pipeline
  { name: 'pan review request <id>', description: 'Re-request review on an issue', group: 'Review' },
  { name: 'pan review abort <id>', description: 'Abort an in-flight review cycle', group: 'Review' },
  { name: 'pan review restart <id>', description: 'Restart review with optional model override', group: 'Review' },

  // Memory
  { name: 'pan memory search <q>', description: 'Search Overdeck memory observations across an issue/project', group: 'Memory', keywords: ['observations', 'fts', 'find'] },
  { name: 'pan memory status', description: 'Show memory pipeline status (rollup, extraction, health)', group: 'Memory' },
  { name: 'pan memory health', description: 'Memory pipeline health snapshot', group: 'Memory' },
  { name: 'pan memory reset', description: 'Insert a memory reset marker for a scope', group: 'Memory' },
  { name: 'pan memory rollup', description: 'Generate a daily summary from pending observations', group: 'Memory' },

  // Workspace
  { name: 'pan workspace', description: 'Manage workspaces (create, destroy, list, repair)', group: 'Workspace' },
  { name: 'pan workspace rebuild <id>', description: 'Rebuild a workspace stack (Docker, deps)', group: 'Workspace' },
  { name: 'pan workspace deep-clean', description: 'Deep-clean stale workspaces + Docker resources', group: 'Workspace' },
  { name: 'pan workspace reap', description: 'Reap orphaned workspaces no longer tied to an issue', group: 'Workspace' },

  // Skills / install / sync
  { name: 'pan install', description: 'Install Overdeck prerequisites', group: 'Setup' },
  { name: 'pan init', description: 'Initialize Overdeck in the current project', group: 'Setup' },
  { name: 'pan sync', description: 'Sync skills + agents from devroot into ~/.claude/', group: 'Setup', keywords: ['skills', 'agents'] },
  { name: 'pan skills', description: 'List, install, and manage skills', group: 'Setup' },

  // Backup
  { name: 'pan backup list', description: 'List Overdeck backups', group: 'Backup' },
  { name: 'pan backup clean', description: 'Remove old backups beyond retention', group: 'Backup' },
  { name: 'pan restore [timestamp]', description: 'Restore Overdeck state from a backup', group: 'Backup' },

  // Release
  { name: 'pan release stable --version X.Y.Z', description: 'Cut a stable @overdeck/* release (bump + tag + notes)', group: 'Release', keywords: ['publish', 'tag', 'version'] },
  { name: 'pan release canary', description: 'Cut a canary release', group: 'Release' },

  // Flywheel + close-out
  { name: 'pan flywheel', description: 'Start, stop, and inspect the Fix-All Flywheel orchestrator', group: 'Flywheel', keywords: ['orchestrator', 'all', 'fixall'] },
  { name: 'pan close <id>', description: 'Close-out ceremony for a completed and merged issue', group: 'Flywheel', keywords: ['complete', 'archive'] },
  { name: 'pan reopen <id>', description: 'Re-enter the pipeline for a closed/cancelled issue', group: 'Flywheel' },

  // Misc
  { name: 'pan fork <conv>', description: 'Fork a Overdeck conversation into a new branch session', group: 'Conversations' },
  { name: 'pan unarchive-conversation <query>', description: 'Restore an archived Overdeck conversation', group: 'Conversations' },
  { name: 'pan cost', description: 'Token + dollar cost report for recent runs', group: 'Reporting', keywords: ['spend', 'tokens'] },
  { name: 'pan resources', description: 'RAM usage by agents, conversations, and system processes', group: 'Reporting', keywords: ['ram', 'memory', 'cpu'] },
];

// ─── Memory search row shape ──────────────────────────────────────────────────

interface MemoryFtsSnippetRow {
  rowid: number;
  display_content: string;
  doc_type: string;
  source: string;
  project_id: string;
  workspace_id: string;
  issue_id: string;
  entry_date: string;
  entry_time: string;
  tags: string;
  excerpt: string;
  bm25: number;
}

export interface PaletteSearchHit {
  kind: 'memory' | 'observation' | 'summary';
  id: string;
  projectId: string;
  workspaceId: string;
  issueId: string;
  timestamp: string;
  displayContent: string;
  excerpt: string;
  excerptSegments: PaletteExcerptSegment[];
  tags: string[];
  docType: string;
  rank: number;
}

export type PaletteExcerptSegment =
  | { kind: 'text'; value: string }
  | { kind: 'match'; value: string };

const EXCERPT_OPEN = '⦇';   // ⦇
const EXCERPT_CLOSE = '⦈';  // ⦈

function classifyKind(docType: string): PaletteSearchHit['kind'] {
  if (docType === 'observation') return 'observation';
  if (docType === 'summary') return 'summary';
  return 'memory';
}

function tokenizeExcerpt(excerpt: string): PaletteExcerptSegment[] {
  if (!excerpt) return [];
  const segments: PaletteExcerptSegment[] = [];
  let cursor = 0;
  while (cursor < excerpt.length) {
    const open = excerpt.indexOf(EXCERPT_OPEN, cursor);
    if (open === -1) {
      segments.push({ kind: 'text', value: excerpt.slice(cursor) });
      break;
    }
    if (open > cursor) {
      segments.push({ kind: 'text', value: excerpt.slice(cursor, open) });
    }
    const close = excerpt.indexOf(EXCERPT_CLOSE, open + 1);
    if (close === -1) {
      segments.push({ kind: 'text', value: excerpt.slice(open + 1) });
      break;
    }
    segments.push({ kind: 'match', value: excerpt.slice(open + 1, close) });
    cursor = close + 1;
  }
  return segments;
}

function splitTags(value: string): string[] {
  return value.split(',').map((entry) => entry.trim()).filter(Boolean);
}

export interface PaletteConversationHit {
  /** Best chunk's session id; title-only rows: the conversation's Claude session locator, else conversationId. */
  sessionId: string;
  conversationId: string;
  /** Best chunk's encoded ~/.claude/projects dir; '' for title-only rows. */
  projectId: string;
  /** Dashboard project key (name ?? key) this conversation's cwd lives under, so
   *  the palette can route to the right deck. Null when under no registered project. */
  projectKey: string | null;
  /** PAN-6230 FR-3: the registration key (projects.yaml map key) of that project, for
   *  MCP results that show the key beside the name. Null when under no registered project. */
  projectRegistrationKey: string | null;
  /** Parent session UUID when this hit is a Claude subagent transcript (PAN-3982). */
  parentSessionId: string | null;
  /** Bare subagent id (`agent-<id>.jsonl` → `<id>`), the rail's `?subagent=` value. */
  subagentId: string | null;
  /** Conversation title (manual or AI-refined); null when the row has none or no conversation row exists. */
  title: string | null;
  /** True when the conversation row is archived (PAN-4358). */
  archived: boolean;
  /** Ranking band: title match > prose/semantic transcript match > path/tool-output-only match. */
  matchTier: 'title' | 'text' | 'path';
  /** Chunk hits for this conversation in the candidate pool; 0 for title-only rows. */
  hitCount: number;
  /** Best chunk's role; '' for title-only rows. */
  role: string;
  /** Best chunk's timestamp; title-only rows: last activity (last_attached_at ?? created_at) as ISO. */
  ts: string | null;
  /** Newest matching activity: the newest pool chunk `ts`, or a title match's last activity (PAN-5677). Newest-first ordering and the date chip use it. */
  lastMatchAt: string | null;
  /** Byte offset of the best chunk; null for title-only rows (open without a message target). */
  byteOffset: number | null;
  /** Best chunk text (first 240 chars); title-only rows: the title. */
  displayContent: string;
  excerpt: string;
  excerptSegments: Array<{ text: string; match: boolean }>;
  /** 1-based position in the grouped, tiered order. */
  rank: number;
  /**
   * PAN-5849 D9: who started this row. A subagent hit or a session with no
   * conversation row is `agent`; otherwise the row's `started_by` (NULL = `unknown`).
   */
  startedBy: ConversationStartedBy;
  /** PAN-5849 D8: the starting conversation's title (else name), for `agent` rows with a known starter; else null. */
  startedFrom: string | null;
  /** PAN-2649: the conversation's harness, else the one the transcript's path tells; null when unknown. */
  harness: RuntimeName | null;
  /** PAN-2649: the conversation's model; null when unknown. */
  model: string | null;
}

/** PAN-5849 D4: Mine = operator + unknown; Agents = agent + pipeline; All = everything. */
export type PaletteConversationOrigin = 'mine' | 'agents' | 'all';

export function matchesConversationOrigin(startedBy: ConversationStartedBy, origin: PaletteConversationOrigin): boolean {
  if (origin === 'mine') return startedBy === 'operator' || startedBy === 'unknown';
  if (origin === 'agents') return startedBy === 'agent' || startedBy === 'pipeline';
  return true;
}

interface StartOrigin {
  startedBy: ConversationStartedBy;
  startedFrom: string | null;
}

/** What a row says about its conversation beside its identity. */
type ConversationFacts = StartOrigin & Pick<ConversationBatchLookupRow, 'cwd' | 'harness' | 'model'>;

/** D9: a subagent chunk or a session with no conversation row. */
const AGENT_ORIGIN: StartOrigin = { startedBy: 'agent', startedFrom: null };

/** A session with no conversation row: its id stands for the name. */
function unregisteredSession(sessionId: string): ConversationBatchLookupRow {
  return { name: sessionId, projectKey: null, title: null, archived: false, cwd: '', harness: null, model: null, ...AGENT_ORIGIN };
}

function toIdentity(conversation: ConversationBatchLookupRow, registered: boolean): ConversationIdentity {
  return {
    conversationId: conversation.name,
    projectKey: conversation.projectKey,
    title: conversation.title,
    archived: conversation.archived,
    startedBy: conversation.startedBy,
    registered,
  };
}

interface ProjectDirMatch {
  enc: string;
  key: string;
  yamlKey: string;
}

/**
 * Encode a cwd the way Claude Code names its `~/.claude/projects/<dir>` folders —
 * path separators and dots become hyphens. A conversation chunk's `projectId` IS
 * that dir name, so encoding each registered project's real path the same way lets
 * us match a hit back to its dashboard project.
 */
function encodeProjectPath(path: string): string {
  return path.replace(/[/.]/g, '-');
}

function registeredProjectDirs(): ProjectDirMatch[] {
  try {
    return listProjectsSync().map((p) => ({
      enc: encodeProjectPath(p.config.path),
      key: p.config.name ?? p.key,
      yamlKey: p.key,
    }));
  } catch (error) {
    console.error('[palette] failed to list projects for conversation routing:', error);
    return [];
  }
}

/**
 * The registered project whose cwd contains this conversation (its `key` is the
 * dashboard project key, `name ?? key`), or null when it is under no registered
 * project. Longest-prefix wins so a workspace path
 * (`…-overdeck-workspaces-feature-x`) resolves to its parent project's deck
 * rather than a phantom one.
 */
function resolveConversationProjectDir(projectId: string, dirs: ProjectDirMatch[]): ProjectDirMatch | null {
  let best: ProjectDirMatch | null = null;
  for (const dir of dirs) {
    if (!dir.enc) continue;
    if (projectId === dir.enc || projectId.startsWith(`${dir.enc}-`)) {
      if (!best || dir.enc.length > best.enc.length) best = dir;
    }
  }
  return best;
}

function toPaletteConversationHit(
  row: GroupedConversationHit,
  rank: number,
  projectDirs: ProjectDirMatch[],
  conversations: Map<string, ConversationFacts>,
): PaletteConversationHit {
  const { identity, tier, hitCount, bestHit, titleMatch } = row;
  const facts = conversations.get(identity.conversationId);

  if (bestHit) {
    const origin = bestHit.parentSessionId ? AGENT_ORIGIN : (facts ?? AGENT_ORIGIN);
    // A subagent transcript opens through its parent conversation (PAN-3982).
    const parentSessionId = bestHit.parentSessionId ?? null;
    const explicitProject = identity.projectKey
      ? projectDirs.find((dir) => dir.yamlKey === identity.projectKey || dir.key === identity.projectKey)
      : undefined;
    const project = explicitProject ?? resolveConversationProjectDir(bestHit.projectId || encodeProjectPath(facts?.cwd ?? ''), projectDirs);
    return {
      sessionId: bestHit.sessionId,
      conversationId: identity.conversationId,
      projectId: bestHit.projectId,
      projectKey: project?.key ?? null,
      projectRegistrationKey: project?.yamlKey ?? null,
      parentSessionId,
      subagentId: parentSessionId ? bestHit.sessionId.replace(/^agent-/, '') : null,
      title: identity.title,
      archived: identity.archived,
      matchTier: tier,
      hitCount,
      role: bestHit.role,
      ts: bestHit.ts,
      lastMatchAt: row.latestMatchAt,
      byteOffset: bestHit.byteOffset,
      displayContent: bestHit.text.slice(0, 240),
      excerpt: bestHit.excerpt,
      excerptSegments: bestHit.excerptSegments,
      rank,
      startedBy: origin.startedBy,
      startedFrom: origin.startedFrom,
      // Only a search that ran out of time gives hits without a path; just Claude indexes subagents.
      harness: facts?.harness ?? (bestHit.filePath ? harnessOfTranscriptPath(bestHit.filePath) : parentSessionId ? 'claude-code' : null),
      model: facts?.model ?? null,
    };
  }
  const origin: StartOrigin = facts ?? { startedBy: 'unknown', startedFrom: null };

  // Title-only row: no chunk hit in the candidate pool, open with no message target (D13).
  const explicitProject = titleMatch?.projectKey
    ? projectDirs.find((dir) => dir.yamlKey === titleMatch.projectKey || dir.key === titleMatch.projectKey)
    : undefined;
  const project = explicitProject ?? resolveConversationProjectDir(encodeProjectPath(titleMatch?.cwd ?? ''), projectDirs);
  return {
    sessionId: titleMatch?.sessionId ?? identity.conversationId,
    conversationId: identity.conversationId,
    projectId: '',
    projectKey: project?.key ?? null,
    projectRegistrationKey: project?.yamlKey ?? null,
    parentSessionId: null,
    subagentId: null,
    title: identity.title,
    archived: identity.archived,
    matchTier: tier,
    hitCount,
    role: '',
    ts: row.lastActivityAt,
    lastMatchAt: row.latestMatchAt,
    byteOffset: null,
    displayContent: identity.title ?? '',
    excerpt: '',
    excerptSegments: [],
    rank,
    startedBy: origin.startedBy,
    startedFrom: origin.startedFrom,
    harness: facts?.harness ?? null,
    model: facts?.model ?? null,
  };
}

const CONVERSATION_CHUNK_POOL = 300;
const TITLE_MATCH_LIMIT = 50;

/**
 * D6: drop the chunks and title matches the origin filter rejects, before
 * grouping, so the limit counts filtered rows. A subagent chunk is `agent`;
 * any other chunk takes its root conversation's `started_by`.
 */
function filterByOrigin(
  hits: ConversationSearchHit[],
  titleMatches: TitleSearchMatch[],
  routeable: (root: string) => ConversationBatchLookupRow,
  origin: PaletteConversationOrigin,
): { hits: ConversationSearchHit[]; titleMatches: TitleSearchMatch[] } {
  if (origin === 'all') return { hits, titleMatches };
  return {
    hits: hits.filter((hit) => matchesConversationOrigin(
      hit.parentSessionId ? 'agent' : routeable(hit.sessionId).startedBy,
      origin,
    )),
    titleMatches: titleMatches.filter((match) => matchesConversationOrigin(match.startedBy, origin)),
  };
}

interface ConversationSearchAnswer {
  rows: PaletteConversationHit[];
  semantic: ConversationSemanticStatus;
  /** Matching conversations after the origin filter, before the cut to `limit` (PAN-2649 D-10). */
  total: number;
  /** The real number may be higher than `total`. */
  totalCapped: boolean;
}

async function searchConversations(
  rawQuery: string,
  matchQuery: string,
  limit: number,
  signal?: AbortSignal,
  sort: ConversationSearchSort = 'relevance',
  origin: PaletteConversationOrigin = 'all',
  isHidden: (conversation: string) => boolean = isManagedBotConversationName,
): Promise<ConversationSearchAnswer> {
  const [{ hits, semantic, capped }, foundTitles] = await Promise.all([
    searchConversationChunks({ rawQuery, matchQuery, limit: CONVERSATION_CHUNK_POOL, candidateLimit: CONVERSATION_CHUNK_POOL, signal }),
    Promise.resolve().then(() => searchConversationTitles(rawQuery, TITLE_MATCH_LIMIT)).catch((error: unknown) => {
      console.error('[palette] conversation title search failed:', error);
      return null;
    }),
  ]);
  signal?.throwIfAborted();
  const titleMatches = foundTitles ?? [];
  // One batched lookup for the whole pool; one per hit blocked the event loop for 250-500 ms (PAN-4358 review).
  const resolved = await resolveConversationsForTranscripts(hits);
  signal?.throwIfAborted();
  const routeable = (root: string): ConversationBatchLookupRow => resolved.get(root) ?? unregisteredSession(root);
  const facts = new Map<string, ConversationFacts>();
  for (const row of resolved.values()) facts.set(row.name, row);
  for (const match of titleMatches) facts.set(match.conversationId, match);
  // PAN-8188: what was said in a chat with a managed bot is found there, not here.
  const kept = filterByOrigin(
    hits.filter((hit) => !isHidden(routeable(hit.parentSessionId ?? hit.sessionId).name)),
    titleMatches.filter((match) => !isHidden(match.conversationId)), routeable, origin,
  );
  const projectDirs = registeredProjectDirs();
  const { rows, total } = groupConversationHits({
    hits: kept.hits,
    titleMatches: kept.titleMatches,
    query: rawQuery,
    resolve: (root) => toIdentity(routeable(root), resolved.has(root)),
    limit,
    sort,
  });
  return {
    rows: rows.map((row, index) => toPaletteConversationHit(row, index + 1, projectDirs, facts)),
    semantic,
    total,
    totalCapped: capped || foundTitles === null || foundTitles.length >= TITLE_MATCH_LIMIT,
  };
}

/** PAN-3771: why a search found no conversation; null when the status cannot be read. */
async function readConversationIndexState(): Promise<ConversationIndexState | null> {
  try {
    return toConversationIndexState(await getConversationSearchStatus());
  } catch (error) {
    console.warn('[palette] conversation index state unavailable:', error);
    return null;
  }
}

/** Palette result with nothing found and the semantic legs not run (PAN-5850). */
function emptyPaletteSearch() {
  return {
    memory: [],
    observations: [],
    summaries: [],
    conversations: [],
    conversationSemantic: { state: 'off' } as ConversationSemanticStatus,
    conversationsTotal: 0,
    conversationsHasMore: false,
    conversationsTotalCapped: false,
  };
}

async function searchProjectMemory(
  projectId: string,
  matchQuery: string,
  perProjectLimit: number,
): Promise<PaletteSearchHit[]> {
  const rows = await runMemoryFtsStatement<MemoryFtsSnippetRow[]>(projectId, {
    method: 'all',
    sql: `
      SELECT
        rowid,
        display_content,
        doc_type,
        source,
        project_id,
        workspace_id,
        issue_id,
        entry_date,
        entry_time,
        tags,
        snippet(memory_fts, 0, '${EXCERPT_OPEN}', '${EXCERPT_CLOSE}', '…', 24) AS excerpt,
        bm25(memory_fts) AS bm25
      FROM memory_fts
      WHERE memory_fts MATCH ?
        AND project_id = ?
      ORDER BY bm25(memory_fts) ASC
      LIMIT ?
    `,
    params: [matchQuery, projectId, perProjectLimit],
  }).catch((error: unknown) => {
    // A project may not yet have a memory FTS DB — that's fine, just skip.
    console.error(`[palette] memory search failed for project ${projectId}:`, error);
    return [];
  });

  return rows.map((row) => ({
    kind: classifyKind(row.doc_type),
    id: row.source || `${row.project_id}:${row.rowid}`,
    projectId: row.project_id,
    workspaceId: row.workspace_id,
    issueId: row.issue_id,
    timestamp: row.entry_date && row.entry_time ? `${row.entry_date}T${row.entry_time}` : '',
    displayContent: row.display_content || '',
    excerpt: row.excerpt || '',
    excerptSegments: tokenizeExcerpt(row.excerpt || ''),
    tags: splitTags(row.tags || ''),
    docType: row.doc_type || '',
    rank: row.bm25,
  }));
}

// ─── Route: GET /api/palette/commands ─────────────────────────────────────────

const getPaletteCommandsRoute = HttpRouter.add(
  'GET',
  '/api/palette/commands',
  Effect.sync(() => jsonResponse({ commands: PAN_COMMANDS })),
);

// ─── Route: GET /api/palette/search?q=&limit=&sort=relevance|recent&origin= ───

/**
 * `signal` is the HTTP request's abort signal (PAN-5447): a client that left
 * (a superseded palette keystroke) stops the search before its vector scan.
 */
export async function runPaletteSearch(
  rawQuery: string,
  limit: number,
  signal?: AbortSignal,
  sort: ConversationSearchSort = 'relevance',
  origin: PaletteConversationOrigin = 'all',
  isHidden?: (conversation: string) => boolean,
) {
  if (rawQuery.length === 0) return emptyPaletteSearch();

  const matchQuery = buildMatchQuery(rawQuery);
  if (!matchQuery) return emptyPaletteSearch();

  let projects: string[] = [];
  try {
    projects = listProjectsSync().map((p) => p.key);
  } catch (error) {
    console.error('[palette] failed to list projects:', error);
    return emptyPaletteSearch();
  }

  // Memory FTS and conversation search run concurrently (PAN-5447 D10).
  const perProject = Math.max(5, Math.ceil((limit * 2) / Math.max(1, projects.length)));
  const [nested, { rows: conversations, semantic: conversationSemantic, total: conversationsTotal, totalCapped: conversationsTotalCapped }] = await Promise.all([
    Promise.all(projects.map((projectId) => searchProjectMemory(projectId, matchQuery, perProject))),
    searchConversations(rawQuery, matchQuery, limit, signal, sort, origin, isHidden),
  ]);
  signal?.throwIfAborted();

  const all = nested.flat().sort((a, b) => a.rank - b.rank);
  const observations: PaletteSearchHit[] = [];
  const memory: PaletteSearchHit[] = [];
  const summaries: PaletteSearchHit[] = [];
  for (const hit of all) {
    if (hit.kind === 'observation') observations.push(hit);
    else if (hit.kind === 'summary') summaries.push(hit);
    else memory.push(hit);
  }
  const conversationCoverage = missingHarnesses();
  const conversationIndex = conversations.length === 0 ? await readConversationIndexState() : null;
  signal?.throwIfAborted();
  return {
    memory: memory.slice(0, limit),
    observations: observations.slice(0, limit),
    summaries: summaries.slice(0, limit),
    conversations,
    conversationSemantic,
    conversationsTotal,
    conversationsHasMore: conversationsTotal > conversations.length,
    conversationsTotalCapped,
    ...(conversationIndex ? { conversationIndex } : {}),
    ...(conversationCoverage ? { conversationCoverage } : {}),
  };
}

const getPaletteSearchRoute = HttpRouter.add(
  'GET',
  '/api/palette/search',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originCheck = validateOrigin(request);
    if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    const authError = rejectUnauthorizedDashboardRequest(request);
    if (authError) return authError;

    const url = new URL(request.url, 'http://localhost');
    const rawQuery = (url.searchParams.get('q') ?? '').trim();
    const limitParam = url.searchParams.get('limit');
    const limit = Math.max(1, Math.min(50, limitParam ? parseInt(limitParam, 10) || 20 : 20));
    const sort: ConversationSearchSort = url.searchParams.get('sort') === 'recent' ? 'recent' : 'relevance';
    const originParam = url.searchParams.get('origin');
    const origin: PaletteConversationOrigin = originParam === 'mine' || originParam === 'agents' ? originParam : 'all';

    const credential = resolveRequestCredential(request);
    const isHidden = credential && mayOpenManagedBotSessions(credential) ? isManagedBotConversationName : isManagedBotSession;

    // The signal aborts when NodeHttpServer interrupts this request fiber on
    // client disconnect (PAN-5447), so superseded searches stop early.
    return yield* Effect.promise(async (signal) => {
      try {
        const data = await runPaletteSearch(rawQuery, limit, signal, sort, origin, isHidden);
        return jsonResponse(data);
      } catch (err) {
        if (signal.aborted) return jsonResponse({ error: 'palette search aborted' }, { status: 499 });
        const msg = err instanceof Error ? `${err.message}\n${err.stack ?? ''}` : String(err);
        console.error('[palette] search failed:', msg);
        return jsonResponse({ error: 'palette search failed', detail: msg }, { status: 500 });
      }
    });
  }),
);

export const paletteRouteLayer = Layer.mergeAll(
  getPaletteCommandsRoute,
  getPaletteSearchRoute,
);

export default paletteRouteLayer;
