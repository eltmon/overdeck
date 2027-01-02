import { LEGACY_CONVERSATION_SELECT, type LegacyConversationRow } from './conversation-select.js';
/**
 * Conversations domain — ConversationsResolver (read door) + ConversationWriter (write door)
 * + TranscriptsResolver (shared read door over JSONL index) + TranscriptsWriter (cache-maint).
 *
 * Critical invariant: the backing session files (claude/pi/codex JSONL) are SACRED.
 * ConversationWriter touches only the DB and creates NEW backing files via forkNewFile;
 * it NEVER mutates, truncates, appends-to, or deletes an existing one.
 * TranscriptsResolver has no write methods at all — mechanically enforced by the surface.
 *
 * Writer durability diverges from Issues: conversations have NO git mirror.
 * The DB row IS the source of truth (schema 90-96). ConversationWriter has no Records dep.
 */

import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

import { Context, Effect, Schema, Stream } from 'effect';

import type { RuntimeName } from '../runtimes/types.js';
import type {
  ConversationPullRequests, PullRequestKey, PullRequestLink, PullRequestLinkedConversation, PullRequestLinkSource,
} from '@overdeck/contracts';
import { getOverdeckDatabase } from './infra.js';
import { sharedConversationRows } from './conversation-shared-rows.js';
import { parseSkillOverridesColumn } from './conversation-launch-context.js';
import { retireConversationName, vacateConversationName } from './conversation-replace.js';
import { storedDeliveryMethod } from '../agents/stored-delivery-method.js';
import { resolveWorkspaceForCwd } from '../workspaces/resolver.js';
import { getEventStore } from '../../dashboard/server/event-store.js';
import { ensureDiscoveredSessionsSchema } from './discovered-sessions.js';
import { localEnvironmentId } from './conversation-environment.js';
import {
  defaultConversationStartOrigin,
  isConversationStartedBy,
  resolveStarterConversationId,
  type ConversationStartedBy,
  type ConversationStartOrigin,
} from './conversation-started-by.js';
import { readLatestIndexedSessionId } from '../session-history.js';
import { notifyConversationSessionChanged } from './conversation-session-events.js';
import { KNOWN_HARNESSES } from '@overdeck/contracts';

// ── Local Drizzle table definitions ──────────────────────────────────────────
// Mirror locked schema (docs/overdeck-remodel/overdeck-schema.ts:97-163).
// No FK or index annotations here — those live in the compiled migration only.

// ── Entity schemas ────────────────────────────────────────────────────────────

const ConversationId   = Schema.String.pipe(Schema.brand('ConversationId'));
export type  ConversationId   = typeof ConversationId.Type;

const ConversationName = Schema.String.pipe(Schema.brand('ConversationName'));
export type  ConversationName = typeof ConversationName.Type;

// 'pi' is a live harness again (PAN-5212); its pre-PAN-1989 rows really ran on pi.
export const Harness     = Schema.Literals(['claude-code', 'pi', 'ohmypi', 'codex', 'acp', 'kimi-code', 'opencode', 'muse', 'prime-agent', 'grok', 'antigravity']);
export type  Harness     = typeof Harness.Type;

export const TitleSource = Schema.Literals(['manual', 'auto', 'ai', 'ai-refined', 'ai-explicit', 'default']);
export type  TitleSource = typeof TitleSource.Type;

const FavoriteType = Schema.Literals(['conversation', 'project']);
export type  FavoriteType = typeof FavoriteType.Type;

const BackingFile = Schema.Struct({
  harness:   Harness,
  locator:   Schema.String,
  createdAt: Schema.Date,
});
export type BackingFile = typeof BackingFile.Type;

export const Conversation = Schema.Struct({
  id:                  ConversationId,
  name:                ConversationName,
  cwd:                 Schema.String,
  issueId:             Schema.NullOr(Schema.String),
  harness:             Schema.NullOr(Harness),
  model:               Schema.NullOr(Schema.String),
  effort:              Schema.NullOr(Schema.String),
  title:               Schema.NullOr(Schema.String),
  titleSource:         Schema.NullOr(TitleSource),
  createdAt:           Schema.Date,
  archivedAt:          Schema.NullOr(Schema.Date),
  handoffDocPath:      Schema.NullOr(Schema.String),
  handoffTargetConvId: Schema.NullOr(ConversationId),
  clearedToConvId:     Schema.NullOr(ConversationId),
  /** Explicit project assignment override (PAN-1577). Null = fall back to deriving the project from cwd. */
  projectKey:          Schema.NullOr(Schema.String),
  files:               Schema.Array(BackingFile),
});
export type Conversation = typeof Conversation.Type;

export const ConversationFilter = Schema.Struct({
  archived: Schema.optional(Schema.Boolean),
  issueId:  Schema.optional(Schema.String),
});
export type ConversationFilter = typeof ConversationFilter.Type;

const ParsedTranscript = Schema.Struct({
  messages:     Schema.Array(Schema.Unknown),
  messageCount: Schema.Number,
  models:       Schema.Array(Schema.String),
  firstTs:      Schema.NullOr(Schema.Date),
  lastTs:       Schema.NullOr(Schema.Date),
});
export type ParsedTranscript = typeof ParsedTranscript.Type;

const TranscriptSubject = Schema.Union([Conversation, ConversationName]);
export type  TranscriptSubject = typeof TranscriptSubject.Type;

export const Transcript = Schema.Struct({
  backingFilePath: Schema.String,
  sessionId:       Schema.NullOr(Schema.String),
  harness:         Schema.NullOr(Harness),
  workspacePath:   Schema.NullOr(Schema.String),
  messageCount:    Schema.NullOr(Schema.Number),
  models:          Schema.NullOr(Schema.Array(Schema.String)),
  tokenInput:      Schema.NullOr(Schema.Number),
  tokenOutput:     Schema.NullOr(Schema.Number),
  firstTs:         Schema.NullOr(Schema.Date),
  lastTs:          Schema.NullOr(Schema.Date),
  panIssueId:      Schema.NullOr(Schema.String),
  panAgentId:      Schema.NullOr(Schema.String),
});
export type Transcript = typeof Transcript.Type;

// ── Error types ───────────────────────────────────────────────────────────────

class ConversationNotFound extends Schema.TaggedError<ConversationNotFound>()(
  'ConversationNotFound', { name: ConversationName },
) {}

class AlreadyArchived extends Schema.TaggedError<AlreadyArchived>()(
  'AlreadyArchived', { name: ConversationName },
) {}

class NotArchived extends Schema.TaggedError<NotArchived>()(
  'NotArchived', { name: ConversationName },
) {}

// ── Internal sync decoders (known-shape DB rows) ──────────────────────────────

// ── Row type aliases ───────────────────────────────────────────────────────────

// ── Internal row mappers ───────────────────────────────────────────────────────

// ── ConversationsResolver — read door ─────────────────────────────────────────

export class ConversationsResolver extends Context.Service<ConversationsResolver, {
  readonly get:           (name: ConversationName) => Effect.Effect<Conversation, ConversationNotFound>;
  readonly list:          (f: ConversationFilter)  => Effect.Effect<ReadonlyArray<Conversation>>;
  readonly getCurrent:    ()                        => Effect.Effect<Conversation, ConversationNotFound>;
  readonly getHandoffDoc: (name: ConversationName)  => Effect.Effect<string, ConversationNotFound>;
  /** PAN-3822: every PR link on a conversation (dismissed included) + the effective one. */
  readonly listPullRequests:   (name: ConversationName) => Effect.Effect<ConversationPullRequests, ConversationNotFound>;
  /** PAN-3822 reverse index: the conversations with a live link to a PR. */
  readonly linkedToPullRequest: (key: PullRequestKey) => Effect.Effect<ReadonlyArray<PullRequestLinkedConversation>>;
}>()('overdeck/ConversationsResolver') {}

// ── TranscriptsResolver — shared read door (JSONL index + sacred file reads) ──
// Read-only: no method writes a backing file or the transcripts index.

export class TranscriptsResolver extends Context.Service<TranscriptsResolver, {
  readonly resolveFiles: (subject: TranscriptSubject) => Effect.Effect<ReadonlyArray<string>>;
  readonly parse:        (subject: TranscriptSubject) => Effect.Effect<ParsedTranscript>;
  readonly serialize:    (subject: TranscriptSubject) => Effect.Effect<string>;
  readonly watch:        (subject: TranscriptSubject) => Stream.Stream<ParsedTranscript>;
  readonly get:          (key: string)             => Effect.Effect<Transcript>;
  readonly list:         (f: ConversationFilter)   => Effect.Effect<ReadonlyArray<Transcript>>;
  readonly stats:        ()                        => Effect.Effect<{ count: number; managed: number }>;
  readonly search:       (query: string)           => Effect.Effect<ReadonlyArray<Transcript>>;
}>()('overdeck/TranscriptsResolver') {}

// ── TranscriptsWriter — cache-maintenance write door ─────────────────────────
// Mutates the `transcripts` index (rebuilt from JSONL); NEVER writes a sacred file.

export class TranscriptsWriter extends Context.Service<TranscriptsWriter, {
  readonly scan:    (dirs?: ReadonlyArray<string>) => Effect.Effect<{ scanned: number }>;
  readonly rebuild: (dirs?: ReadonlyArray<string>) => Effect.Effect<{ scanned: number }>;
  readonly enrich:  (ids?: ReadonlyArray<string>)  => Effect.Effect<{ enriched: number }>;
  readonly embed:   (ids?: ReadonlyArray<string>)  => Effect.Effect<{ embedded: number }>;
}>()('overdeck/TranscriptsWriter') {}

// ── ConversationWriter — write door ───────────────────────────────────────────
// Writes ONLY the DB (conversations / favorites / conversation_files tables) and
// creates NEW backing files via the fork primitive. NEVER mutates an existing file.
// NO Records dependency — the DB row IS the source of truth (no git mirror).

export class ConversationWriter extends Context.Service<ConversationWriter, {
  readonly create: (opts: {
    name: ConversationName; cwd: string; model?: string; effort?: string;
    harness?: Harness; issueId?: string; projectKey?: string; title?: string;
  }) => Effect.Effect<Conversation>;
  readonly archive:       (name: ConversationName) => Effect.Effect<Conversation, ConversationNotFound | AlreadyArchived>;
  readonly unarchive:     (name: ConversationName) => Effect.Effect<Conversation, ConversationNotFound | NotArchived>;
  readonly setFavorite:   (type: 'conversation' | 'project', itemId: string) => Effect.Effect<void>;
  readonly unsetFavorite: (type: 'conversation' | 'project', itemId: string) => Effect.Effect<void>;
  readonly retitle:       (name: ConversationName, title: string, source: 'manual' | 'auto' | 'ai') =>
    Effect.Effect<Conversation, ConversationNotFound>;
  readonly setModel:   (name: ConversationName, model: string)    => Effect.Effect<Conversation, ConversationNotFound>;
  readonly setHarness: (name: ConversationName, harness: Harness) => Effect.Effect<Conversation, ConversationNotFound>;
  /** Explicit project assignment override (PAN-1577); pass null to clear it back to cwd-derived grouping. */
  readonly setProjectKey: (name: ConversationName, projectKey: string | null) => Effect.Effect<Conversation, ConversationNotFound>;
  /** PAN-3822: explicit PR link (upsert) and unlink (tombstone via dismissed_at). */
  readonly linkPullRequest:   (name: ConversationName, ref: PullRequestKey & { url: string }, source: Exclude<PullRequestLinkSource, 'branch'>) =>
    Effect.Effect<PullRequestLink, ConversationNotFound>;
  readonly unlinkPullRequest: (name: ConversationName, key: PullRequestKey) => Effect.Effect<{ unlinked: boolean }, ConversationNotFound>;
  readonly handoff:     (source: ConversationName, target: ConversationName, docPath: string) =>
    Effect.Effect<{ conversation: Conversation; backingFile: string }, ConversationNotFound>;
  readonly clear:       (source: ConversationName) =>
    Effect.Effect<{ conversation: Conversation; backingFile: string }, ConversationNotFound>;
  readonly summaryFork: (source: ConversationName, opts: { mode: 'summary' | 'plain'; model?: string }) =>
    Effect.Effect<{ conversation: Conversation; backingFile: string }, ConversationNotFound>;
  readonly compact:     (name: ConversationName) =>
    Effect.Effect<{ conversation: Conversation; backingFile: string }, ConversationNotFound>;
}>()('overdeck/ConversationWriter') {}

// ── Legacy-compatible sync door ──────────────────────────────────────────────
//
// These exports keep the current dashboard/CLI call sites synchronous while
// moving the storage boundary to overdeck.db. They must not call the legacy
// legacy database conversation helpers.

export type LegacyTitleSource = 'auto' | 'ai' | 'ai-refined' | 'ai-explicit' | 'manual' | 'default';

export interface ForkRequest {
  parentConversationName: string;
  sessionId: string;
  forkMode: 'summary' | 'plain' | 'handoff';
  issueId?: string;
  summaryModel?: string;
  localSummaryOnly: boolean;
  includeThinkingInSummary?: boolean;
  summaryHarness?: RuntimeName;
  handoffFocus?: string;
  handoffAuthor: 'source' | 'external';
  handoffAuthorModel?: string;
  handoffAuthorHarness?: RuntimeName;
  /** Operator-provided title (--title / fork modal). Authoritative: the
   * pipeline must re-apply it after authoring instead of the focus-derived
   * fallback (PAN-3774). */
  title?: string;
  /** PAN-4499: launch without sending the kickoff. */
  hold?: boolean;
  /** PAN-4565: no summary, no author, no parent link; the focus is the kickoff. */ fresh?: boolean;
  /** PAN-5852: Fork from here — recovery re-locates this response in the source, never copies everything. */
  throughMessageId?: string;
}

/** Gauntlet lane roles (PAN-4223 glossary). Stored verbatim in `conversations.lane_role`. */
export const LANE_ROLES = ['builder', 'critic', 'verifier', 'play', 'orchestrator'] as const;
export type LaneRole = (typeof LANE_ROLES)[number];

export interface LegacyConversation {
  id: number;
  name: string;
  tmuxSession: string;
  status: 'active' | 'ended';
  cwd: string;
  issueId: string | null;
  createdAt: string;
  endedAt: string | null;
  lastAttachedAt: string | null;
  claudeSessionId: string | null;
  title: string | null;
  titleSource: LegacyTitleSource | null;
  titleSeed: string | null;
  totalCost: number;
  totalTokens: number;
  archivedAt: string | null;
  model: string | null;
  effort: string | null;
  forkStatus: string | null;
  forkError: string | null;
  harness: RuntimeName | null;
  deliveryMethod: 'auto' | 'tmux' | null;
  spawnError: string | null;
  handoffDocPath: string | null;
  handoffTargetConvId: number | null;
  forkFallbackReason: string | null;
  clearedToConvId: number | null;
  forkRequest: string | null;
  forkRetryCount: number;
  workspaceId: string | null;
  /** Explicit project assignment override. Null = fall back to deriving the project from cwd. */
  projectKey: string | null;
  /** PAN-4185: launch without any Overdeck-injected context (launch bundle, briefing, memory hooks, resume contract). */
  bareContext: boolean;
  /** PAN-4185: Claude Code skips native CLAUDE.md and auto-memory loading (CLAUDE_CODE_DISABLE_CLAUDE_MDS). */
  skipClaudeMd: boolean;
  /** PAN-4486: per-conversation skill on/off map, applied as the narrowest layer at every launch. */
  skillOverrides: Record<string, boolean> | null;
  /** PAN-4223: legacy rowid of the launching conversation (lane door) or the
   * handoff/fork source (successor). Current list nesting; null = top level. */
  parentConversationId: number | null;
  /** PAN-4223: the parent's name, joined at read time. */
  parentConversationName: string | null;
  originalParentConversationUuid?: string | null;
  originalParentConversationId?: number | null;
  originalParentLabel?: string | null;
  directSuccessorCount?: number;
  /** PAN-7110 D-7: archived direct children (`GET /api/conversations/:name/archived-children` lists them). */
  archivedChildCount?: number;
  /** PAN-4223: run key; a run is the set of rows sharing it. Null unless the row is a lane. */
  gauntletRun: string | null;
  /** PAN-4223: the lane's short name inside its run. Null = not a lane (root or successor). */
  laneKey: string | null;
  /** PAN-4223: the lane's role. Null unless the row is a lane. */
  laneRole: LaneRole | null;
  /** PAN-4223 D26: legacy rowid of the builder row a critic or verifier judges. */
  criticOfConversationId: number | null;
  criticOfConversationName: string | null;
  /** PAN-4436: 'vault' = a Session Vault browse copy of a record another machine owns. */
  origin: 'local' | 'vault';
  /** PAN-4436: the owning machine's label for a browse copy; null otherwise. */
  vaultOwnerLabel: string | null;
  /** PAN-4645: environment id of the machine that owns this row; null only for rows not yet stamped. */
  environmentId: string | null;
  /** PAN-4645: environment id the row was released to (#4650), else null. */
  releasedTo: string | null;
  /** PAN-6825: who started the conversation; NULL or an unrecognized value reads as unknown. */
  startedBy: ConversationStartedBy;
  /** PAN-8169: null = not waiting to start; 'waiting', 'failed', or the token of the attempt that launches it now (`kept-start.ts`). */
  awaitingStart: string | null;
}

export type LegacyFavoriteType = 'conversation';

const AGENT_CONVERSATION_PREFIXES = ['agent-', 'planning-', 'specialist-'];

/** PAN-8188: the conversations behind the chats of managed bots. The chat list shows those chats, not the conversation list. */
export const MANAGED_BOT_CONVERSATION_PREFIX = 'mbot-';

export function isManagedBotConversationName(name: string): boolean {
  return name.startsWith(MANAGED_BOT_CONVERSATION_PREFIX);
}

export function isAgentConversationName(name: string): boolean {
  return AGENT_CONVERSATION_PREFIXES.some((p) => name.startsWith(p));
}

/**
 * Live Claude session id for a conversation — consistent across every consumer (PAN-1866).
 *
 * Human conversation-panel rows return the current (newest) conversation_files locator, which
 * fork adoption and the write door (setConversationClaudeSessionId) keep fresh (PAN-2652).
 * Work-agent / specialist conversations rotate Claude sessions without going through the write
 * door, so for them the agent folder's append-only session index is authoritative: resolve its
 * newest entry, falling back to the DB value. Applied at the read door so the CLI, panel,
 * teardown, and frontend all observe the same id. No filesystem read for human rows: this runs
 * per row on every list.
 *
 * Read inline (not via lib/agents.ts) to avoid the agents <-> conversations import cycle.
 */
function resolveLiveSessionId(conv: {
  name: string;
  tmuxSession: string;
  claudeSessionId: string | null;
}): string | null {
  if (!isAgentConversationName(conv.name)) return conv.claudeSessionId;
  return readLatestIndexedSessionId(conv.tmuxSession) ?? conv.claudeSessionId;
}

function overdeckDb() {
  return getOverdeckDatabase();
}

export function toIso(value: number | Date | null | undefined): string | null {
  if (value == null) return null;
  if (value instanceof Date) return value.toISOString();
  return new Date(value).toISOString();
}

export function toMillis(value: Date | string | number = new Date()): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return value;
  return new Date(value).getTime();
}

/** Map a raw DB harness string to a canonical RuntimeName; unknown values read as null. */
export function normalizeHarness(harness: string | null): RuntimeName | null {
  return harness && KNOWN_HARNESSES.has(harness) ? harness as RuntimeName : null;
}

function legacyRowIdForConversationId(id: string | null): number | null {
  if (!id) return null;
  const row = overdeckDb()
    .prepare(`SELECT rowid AS id FROM conversations WHERE id = ?`)
    .get(id) as { id: number } | undefined;
  return row?.id ?? null;
}

function conversationUuidForLegacyId(id: number): string | null {
  const row = overdeckDb()
    .prepare(`SELECT id FROM conversations WHERE rowid = ?`)
    .get(id) as { id: string } | undefined;
  return row?.id ?? null;
}

export function rowToLegacyConversation(row: LegacyConversationRow): LegacyConversation {
  const archivedAt = toIso(row.archived_at);
  return {
    id: row.legacy_id,
    name: row.name,
    tmuxSession: row.tmux_session ?? `conv-${row.name}`,
    status: (row.status ?? (archivedAt ? 'ended' : 'active')) as 'active' | 'ended',
    cwd: row.cwd,
    issueId: row.issue_id ?? null,
    createdAt: toIso(row.created_at) ?? new Date(0).toISOString(),
    endedAt: toIso(row.ended_at) ?? archivedAt,
    lastAttachedAt: toIso(row.last_attached_at),
    claudeSessionId: resolveLiveSessionId({
      name: row.name,
      tmuxSession: row.tmux_session ?? `conv-${row.name}`,
      claudeSessionId: row.claude_session_id ?? null,
    }),
    title: row.title ?? null,
    titleSource: (row.title_source as LegacyTitleSource | null) ?? null,
    titleSeed: row.title ?? null,
    totalCost: row.total_cost ?? 0,
    totalTokens: row.total_tokens ?? 0,
    archivedAt,
    model: row.model ?? null,
    effort: row.effort ?? null,
    forkStatus: row.fork_status ?? null,
    forkError: row.fork_error ?? null,
    harness: normalizeHarness(row.harness),
    deliveryMethod: storedDeliveryMethod(row.delivery_method as 'auto' | 'channels' | 'tmux' | null),
    spawnError: row.spawn_error ?? null,
    handoffDocPath: row.handoff_doc_path ?? null,
    handoffTargetConvId: legacyRowIdForConversationId(row.handoff_target_conv_id),
    forkFallbackReason: row.fork_fallback_reason ?? null,
    clearedToConvId: legacyRowIdForConversationId(row.cleared_to_conv_id),
    forkRequest: row.fork_request ?? null,
    forkRetryCount: row.fork_retry_count ?? 0,
    workspaceId: row.workspace_id ?? null,
    projectKey: row.project_key ?? null,
    bareContext: row.bare_context === 1,
    skipClaudeMd: row.skip_claude_md === 1,
    skillOverrides: parseSkillOverridesColumn(row.skill_overrides),
    parentConversationId: row.parent_legacy_id ?? null,
    parentConversationName: row.parent_name ?? null,
    originalParentConversationUuid: row.original_parent_conversation_id ?? null,
    originalParentConversationId: row.original_parent_legacy_id ?? null,
    originalParentLabel: row.original_parent_label ?? null,
    directSuccessorCount: row.direct_successor_count,
    archivedChildCount: row.archived_child_count,
    gauntletRun: row.gauntlet_run ?? null,
    laneKey: row.lane_key ?? null,
    laneRole: (row.lane_role as LaneRole | null) ?? null,
    criticOfConversationId: row.critic_of_legacy_id ?? null,
    criticOfConversationName: row.critic_of_name ?? null,
    origin: row.origin === 'vault' ? 'vault' : 'local',
    vaultOwnerLabel: row.vault_owner_label ?? null,
    environmentId: row.environment_id ?? null,
    releasedTo: row.released_to ?? null,
    startedBy: isConversationStartedBy(row.started_by) ? row.started_by : 'unknown',
    awaitingStart: row.awaiting_start ?? null,
  };
}

function getConversationByUuid(id: string): LegacyConversation | null {
  const row = overdeckDb()
    .prepare(`${LEGACY_CONVERSATION_SELECT} WHERE c.id = ?`)
    .get(id) as LegacyConversationRow | undefined;
  return row ? rowToLegacyConversation(row) : null;
}

function getConversationUuidByName(name: string): string | null {
  const row = overdeckDb()
    .prepare(`SELECT id FROM conversations WHERE name = ?`)
    .get(name) as { id: string } | undefined;
  return row?.id ?? null;
}

export { getConversationLedgerCosts } from './conversation-ledger-costs.js';

const NOT_AGENT_ROW_SQL = `c.name NOT LIKE 'agent-%' AND c.name NOT LIKE 'planning-%' AND c.name NOT LIKE 'specialist-%'`;

/**
 * PAN-7189: the listed rows, read once and shared until a write to `conversations` or
 * `conversation_files`. They may depend on those two tables only: `resolveLiveSessionId` reads
 * files for agent, planning and specialist rows, so a query that lets those in must not share them.
 */
function sharedListedConversations(): readonly Readonly<LegacyConversation>[] {
  const db = overdeckDb();
  return sharedConversationRows(db, () => (db.prepare(`${LEGACY_CONVERSATION_SELECT}
    WHERE c.archived_at IS NULL AND ${NOT_AGENT_ROW_SQL} AND c.origin <> 'vault'
    ORDER BY c.created_at DESC`).all() as LegacyConversationRow[]).map(rowToLegacyConversation));
}

/** The unarchived operator-side conversations, newest first. The array is the caller's; the rows are frozen. */
export function listConversations(options?: { limit?: number; offset?: number; /** PAN-8188: leave out the sessions of managed bots. */ withoutBots?: boolean }): Readonly<LegacyConversation>[] {
  const [start, limit] = [Math.max(options?.offset ?? 0, 0), options?.limit ?? -1]; // as in SQL, a negative limit is no limit
  const rows = sharedListedConversations();
  return (options?.withoutBots ? rows.filter((row) => !isManagedBotConversationName(row.name)) : rows).slice(start, limit < 0 ? undefined : start + limit);
}

/** The active rows of `listConversations()`, from the same shared read. */
export function listActiveConversations(): Readonly<LegacyConversation>[] {
  return sharedListedConversations().filter((conv) => conv.status === 'active');
}

/**
 * PAN-5271: the unarchived operator-side conversations linked to an issue,
 * newest first — e.g. the `pan handoff` conversation that owns an adopted PR.
 * Agent, planning and specialist rows (which also carry the issue) and lanes
 * (their parent owns the work) are left out.
 */
export function listIssueConversations(issueId: string): LegacyConversation[] {
  const rows = overdeckDb()
    .prepare(`${LEGACY_CONVERSATION_SELECT}
      WHERE c.issue_id IN (SELECT issue_id FROM conversations WHERE UPPER(issue_id) = ?) -- PAN-7176: both sides use the index
        AND c.archived_at IS NULL AND ${NOT_AGENT_ROW_SQL} AND c.lane_role IS NULL AND c.origin <> 'vault'
      ORDER BY c.created_at DESC`)
    .all(issueId.toUpperCase()) as LegacyConversationRow[];
  return rows.map(rowToLegacyConversation);
}

/** PAN-7222: the conversations that run in `folder` or below it, newest first. */
export function listConversationsInFolder(folder: string): LegacyConversation[] {
  const rows = overdeckDb()
    .prepare(`${LEGACY_CONVERSATION_SELECT}
      WHERE (c.cwd = ? OR substr(c.cwd, 1, length(?) + 1) = ? || '/') AND c.archived_at IS NULL AND c.origin <> 'vault'
      ORDER BY c.created_at DESC`)
    .all(folder, folder, folder) as LegacyConversationRow[];
  return rows.map(rowToLegacyConversation);
}

/** PAN-4436: Session Vault browse copies, never returned by listConversations(). */
export function listVaultBrowseConversations(): LegacyConversation[] {
  const rows = overdeckDb()
    .prepare(`${LEGACY_CONVERSATION_SELECT} WHERE c.origin = 'vault' AND c.archived_at IS NULL ORDER BY c.ended_at DESC`)
    .all() as LegacyConversationRow[];
  return rows.map(rowToLegacyConversation);
}

export function getConversationByName(name: string): LegacyConversation | null {
  const row = overdeckDb()
    .prepare(`${LEGACY_CONVERSATION_SELECT} WHERE c.name = ?`)
    .get(name) as LegacyConversationRow | undefined;
  return row ? rowToLegacyConversation(row) : null;
}

export function getConversationById(id: number): LegacyConversation | null {
  const row = overdeckDb()
    .prepare(`${LEGACY_CONVERSATION_SELECT} WHERE c.rowid = ?`)
    .get(id) as LegacyConversationRow | undefined;
  return row ? rowToLegacyConversation(row) : null;
}

export function getConversationByClaudeSessionId(claudeSessionId: string): LegacyConversation | null {
  const row = overdeckDb()
    .prepare(`${LEGACY_CONVERSATION_SELECT}
      WHERE c.id IN (
        SELECT cf.conversation_id FROM conversation_files cf WHERE cf.locator = ?
      )
      ORDER BY c.rowid LIMIT 1`)
    .get(claudeSessionId) as LegacyConversationRow | undefined;
  return row ? rowToLegacyConversation(row) : null;
}
export { findConversationForCostSession } from './conversation-cost-session.js';
/**
 * The unarchived conversation on a session name (PAN-6426). Tries the input as
 * a name (rows that keep the prefix, like `conv-flywheel`), then the stripped
 * name (`conv-foo` → `foo`), then `tmux_session` on a miss. Name tiers come
 * first so a post-/clear parent still beats its sibling; the sibling-first
 * variant is getSupervisedConversationByTmuxSession (PAN-3962).
 */
export function getConversationByTmuxSession(tmuxSession: string): LegacyConversation | null {
  const name = tmuxSession.startsWith('conv-') ? tmuxSession.slice(5) : tmuxSession;
  const db = overdeckDb();
  const row = (db.prepare(`${LEGACY_CONVERSATION_SELECT}
      WHERE c.name IN (?, ?) AND c.archived_at IS NULL
      ORDER BY (c.name = ?) DESC
      LIMIT 1`).get(tmuxSession, name, tmuxSession)
    ?? db.prepare(`${LEGACY_CONVERSATION_SELECT}
      WHERE c.tmux_session = ? AND c.archived_at IS NULL
      ORDER BY c.created_at DESC, c.rowid DESC
      LIMIT 1`).get(tmuxSession)) as LegacyConversationRow | undefined;
  return row ? rowToLegacyConversation(row) : null;
}

/**
 * The conversation an agent id names, with or without the `conv-` prefix (PAN-6885). The exact
 * name wins, so `conv-flywheel`, whose row keeps the prefix, is found; an all-digit id is a
 * name here, never a row id (`resolveConversationKey` reads it as one).
 */
export function getConversationByAgentId(agentId: string): LegacyConversation | null {
  return getConversationByName(agentId) ?? getConversationByTmuxSession(agentId);
}

/** PAN-7222: the conversation that started this one: its recorded starter, else its parent. */
export function getConversationStarter(name: string): LegacyConversation | null {
  const row = overdeckDb()
    .prepare(`${LEGACY_CONVERSATION_SELECT}
      WHERE c.id = (SELECT started_by_conversation_id FROM conversations WHERE name = ?)`)
    .get(name) as LegacyConversationRow | undefined;
  if (row) return rowToLegacyConversation(row);
  const parent = getConversationByName(name)?.parentConversationName;
  return parent ? getConversationByName(parent) : null;
}

/** A tmux session's own row: a post-/clear sibling over its cleared parent (PAN-3962). */
export function getSupervisedConversationByTmuxSession(tmuxSession: string): LegacyConversation | null {
  const name = tmuxSession.startsWith('conv-') ? tmuxSession.slice(5) : tmuxSession;
  const row = overdeckDb().prepare(`${LEGACY_CONVERSATION_SELECT}
      WHERE c.archived_at IS NULL AND (c.tmux_session = ? OR (c.tmux_session IS NULL AND c.name = ?))
      ORDER BY (c.cleared_to_conv_id IS NULL) DESC, (c.status = 'active') DESC, c.created_at DESC, c.rowid DESC
      LIMIT 1`).get(tmuxSession, name) as LegacyConversationRow | undefined;
  return row ? rowToLegacyConversation(row) : null;
}

export function listArchivedConversations(): LegacyConversation[] {
  const rows = overdeckDb()
    .prepare(`${LEGACY_CONVERSATION_SELECT}
      WHERE c.archived_at IS NOT NULL
      ORDER BY c.archived_at DESC, c.created_at DESC`)
    .all() as LegacyConversationRow[];
  return rows.map(rowToLegacyConversation);
}

/**
 * PAN-4223: lane rows (lane_key set), archived or not, oldest first. A run's
 * ledger stays complete after reap archives its lanes (D14), and successors of
 * a lane are never lanes themselves (D21), so they never appear here.
 */
export function listLaneConversations(filter: {
  run?: string;
  parentName?: string;
  key?: string;
  role?: LaneRole;
}): LegacyConversation[] {
  const conditions = ['c.lane_key IS NOT NULL'];
  const params: string[] = [];
  if (filter.run !== undefined) { conditions.push('c.gauntlet_run = ?'); params.push(filter.run); }
  if (filter.parentName !== undefined) { conditions.push('p.name = ?'); params.push(filter.parentName); }
  if (filter.key !== undefined) { conditions.push('c.lane_key = ?'); params.push(filter.key); }
  if (filter.role !== undefined) { conditions.push('c.lane_role = ?'); params.push(filter.role); }
  const rows = overdeckDb()
    .prepare(`${LEGACY_CONVERSATION_SELECT}
      WHERE ${conditions.join(' AND ')}
      ORDER BY c.created_at ASC, c.rowid ASC`)
    .all(...params) as LegacyConversationRow[];
  return rows.map(rowToLegacyConversation);
}

/** Lane standing follows current nesting, then preserved ancestry. Missing history fails closed. */
export function resolveEffectiveLauncher(name: string): LegacyConversation | null {
  const initial = getConversationByName(name);
  if (!initial) return null;
  let current: LegacyConversation = initial;
  const visited = new Set<number>([current.id]);
  while (current.laneKey === null) {
    const parent: LegacyConversation | null = current.parentConversationId !== null
      ? getConversationById(current.parentConversationId)
      : current.originalParentConversationUuid ? getConversationByUuid(current.originalParentConversationUuid) : null;
    if (!parent && current.parentConversationId === null && !current.originalParentConversationUuid) return current;
    if (!parent || visited.has(parent.id)) throw new Error('Conversation ancestry unavailable: source missing or cyclic');
    visited.add(parent.id);
    current = parent;
  }
  return current;
}

const nullIfEmpty = (value: string | undefined): string | null => value?.trim() || null;
export interface CreateConversationOptions {
  name: string;
  tmuxSession: string;
  cwd: string;
  issueId?: string;
  claudeSessionId?: string;
  title?: string;
  titleSource?: LegacyTitleSource;
  titleSeed?: string;
  model?: string;
  effort?: string;
  forkStatus?: string;
  harness?: RuntimeName;
  deliveryMethod?: 'auto' | 'tmux';
  /** PAN-1990: explicit workspace id. Falls back to resolveWorkspaceForCwd(cwd) when omitted. */
  workspaceId?: string | null;
  /** Explicit registered-project association; never inferred from cwd at write time. */
  projectKey?: string | null;
  /** PAN-4185: see LegacyConversation.bareContext. */
  bareContext?: boolean;
  /** PAN-4185: see LegacyConversation.skipClaudeMd. */
  skipClaudeMd?: boolean;
  /** PAN-4486: see LegacyConversation.skillOverrides. An empty map stores NULL. */
  skillOverrides?: Record<string, boolean> | null;
  /** PAN-4223: name of the launching (lane) or source (successor) conversation. Must exist. */
  parentName?: string;
  /** PAN-4223: lane facts; requires parentName. Omitted = a root or a successor. */
  lane?: { run: string; key: string; role: LaneRole; criticOfName?: string };
  /** PAN-4638 D-4638-3: a lane launched for another machine; its parent and critic link live in that machine's stand-in. */
  remoteLaunch?: boolean;
  /** PAN-4638 D-4638-2: refuse an existing name instead of vacating it. */
  refuseExistingName?: boolean;
  /** PAN-5849: who started this row; omitted = defaultConversationStartOrigin (pipeline names, lanes, the Flywheel). Written once. */
  startOrigin?: ConversationStartOrigin;
}

export function createConversation(opts: CreateConversationOptions): LegacyConversation {
  if (opts.name.startsWith('vault-')) throw new Error('conversation names starting with "vault-" are reserved for Session Vault browse copies');
  const db = overdeckDb();
  const id = randomUUID();
  const now = toMillis();
  const workspaceId = opts.workspaceId !== undefined
    ? opts.workspaceId
    : (resolveWorkspaceForCwd(opts.cwd)?.id ?? null);
  // Validate the parent link before the transaction so a bad parent inserts
  // nothing (and never deletes a same-name row).
  if (opts.lane && !opts.parentName && !opts.remoteLaunch) throw new Error('a lane needs a parent');
  if (opts.remoteLaunch && opts.lane?.criticOfName) throw new Error('a remote-launched lane links no builder');
  if (opts.refuseExistingName && getConversationUuidByName(opts.name)) throw new Error(`conversation ${opts.name} exists`);
  let parentId: string | null = null;
  if (opts.parentName) {
    parentId = getConversationUuidByName(opts.parentName);
    if (!parentId) throw new Error(`parent conversation ${opts.parentName} not found`);
  }
  let criticOfId: string | null = null;
  if (opts.lane?.criticOfName) {
    if (opts.lane.role !== 'critic' && opts.lane.role !== 'verifier') throw new Error('only critic and verifier lanes link a builder');
    criticOfId = getConversationUuidByName(opts.lane.criticOfName);
    if (!criticOfId) throw new Error(`critic target ${opts.lane.criticOfName} not found`);
  }
  const origin = opts.startOrigin ?? defaultConversationStartOrigin({ name: opts.name, lane: Boolean(opts.lane || opts.remoteLaunch), parentName: opts.parentName });
  const starterId = origin.startedBy === 'agent' ? resolveStarterConversationId(db, origin.callerName) : null;

  db.transaction(() => {
    vacateConversationName(db, opts.name, now);
    db.prepare(`
      INSERT INTO conversations
        (id, name, cwd, issue_id, harness, model, effort, title, title_source, created_at, archived_at,
         tmux_session, status, fork_status, fork_retry_count, delivery_method, spawn_error, workspace_id, project_key,
         bare_context, skip_claude_md, skill_overrides, parent_conversation_id, gauntlet_run, lane_key, lane_role, critic_of_conversation_id,
         environment_id, started_by, started_by_conversation_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, 'active', ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      id,
      opts.name,
      opts.cwd,
      opts.issueId ?? null,
      opts.harness ?? null,
      nullIfEmpty(opts.model),
      nullIfEmpty(opts.effort),
      opts.title ?? null,
      opts.titleSource ?? (opts.title ? 'auto' : null),
      now,
      opts.tmuxSession ?? null,
      opts.forkStatus ?? null,
      opts.deliveryMethod ?? null,
      null,  // spawn_error starts null
      workspaceId,
      opts.projectKey ?? null,
      opts.bareContext ? 1 : 0,
      opts.skipClaudeMd ? 1 : 0,
      opts.skillOverrides && Object.keys(opts.skillOverrides).length > 0 ? JSON.stringify(opts.skillOverrides) : null,
      parentId,
      opts.lane?.run ?? null,
      opts.lane?.key ?? null,
      opts.lane?.role ?? null,
      criticOfId,
      localEnvironmentId(),
      origin.startedBy,
      starterId,
    );
    if (opts.claudeSessionId) {
      db.prepare(`
        INSERT OR IGNORE INTO conversation_files (conversation_id, harness, locator, created_at)
        VALUES (?, ?, ?, ?)
      `).run(id, opts.harness ?? 'claude-code', opts.claudeSessionId, now);
    }
  })();

  const conv = getConversationByUuid(id);
  if (!conv) throw new Error(`Failed to create conversation ${opts.name}`);
  return conv;
}

export function markConversationEnded(name: string, endedAtMs: number = Date.now()): void {
  overdeckDb()
    .prepare(`UPDATE conversations SET ended_at = ?, status = 'ended' WHERE name = ?`)
    .run(endedAtMs, name);
}

// PAN-1972/PAN-3671: resurrect a conversation when tmux + the harness are alive,
// clearing stale spawn failures and failed fork state. Preserve in-flight fork
// state for stuck-fork recovery. Active rows remain a true no-op.
export function markConversationRunning(name: string): void {
  overdeckDb()
    .prepare(`UPDATE conversations SET status = 'active', ended_at = NULL, spawn_error = NULL,
      fork_error = CASE WHEN fork_status = 'failed' THEN NULL ELSE fork_error END,
      fork_status = CASE WHEN fork_status = 'failed' THEN NULL ELSE fork_status END WHERE name = ? AND status != 'active'`)
    .run(name);
}

// Called once a conversation is confirmed running (resume, reattach, restart,
// fork ready, hook activity). A running harness disproves any earlier spawn
// error, whatever the row's status: markConversationRunning skips active rows,
// so an active row's spawn_error would otherwise never clear (review of #4137).
export function markConversationActive(name: string): void {
  overdeckDb().prepare(`UPDATE conversations SET archived_at = NULL, spawn_error = NULL WHERE name = ?`).run(name);
}

export function reactivateConversationForSpawn(opts: {
  name: string;
  tmuxSession: string;
  cwd: string;
  issueId?: string;
  claudeSessionId?: string;
  model?: string;
  harness?: RuntimeName;
}): void {
  const db = overdeckDb();
  const now = toMillis();
  const id = getConversationUuidByName(opts.name);
  if (!id) return;
  db.prepare(`
    UPDATE conversations
    SET cwd = ?, issue_id = ?, model = ?, harness = ?, archived_at = NULL, stopped_on_purpose_at = NULL,
      status = 'active', ended_at = NULL
    WHERE id = ?
  `).run(opts.cwd, opts.issueId ?? null, nullIfEmpty(opts.model), opts.harness ?? null, id);
  if (opts.claudeSessionId) {
    db.prepare(`
      INSERT OR IGNORE INTO conversation_files (conversation_id, harness, locator, created_at)
      VALUES (?, ?, ?, ?)
    `).run(id, opts.harness ?? 'claude-code', opts.claudeSessionId, now);
  }
}

export function updateLastAttached(name: string): void {
  overdeckDb()
    .prepare(`UPDATE conversations SET last_attached_at = ? WHERE name = ?`)
    .run(Date.now(), name);
}

export function updateConversationTitle(name: string, title: string, titleSource?: LegacyTitleSource): void {
  overdeckDb()
    .prepare(`UPDATE conversations SET title = ?, title_source = COALESCE(?, title_source) WHERE name = ?`)
    .run(title, titleSource ?? null, name);
  try {
    getEventStore().emitOnly({
      type: 'conversation.title_changed',
      timestamp: new Date().toISOString(),
      payload: { conversationName: name, title, titleSource: titleSource ?? '' },
    });
  } catch {
    // Event store is uninitialized in CLI/test contexts; title persistence is enough.
  }
}

export function archiveConversation(name: string): void {
  const db = overdeckDb();
  db.prepare(`UPDATE conversations SET archived_at = ? WHERE name = ?`).run(toMillis(), name);
  db.prepare(`DELETE FROM favorites WHERE type = 'conversation' AND item_id = ?`).run(name);
}

/** PAN-5666: archive the row under `<name>~<id8>` so a new row can take `name`; see retireConversationName. */
export function retireConversation(name: string): string | null {
  return retireConversationName(overdeckDb(), name, toMillis());
}

/** PAN-5666: the rows retired from `name` (named `<name>~…`), newest first. */
export function listRetiredConversations(name: string, limit = 5): LegacyConversation[] {
  const prefix = `${name}~`;
  const rows = overdeckDb()
    .prepare(`${LEGACY_CONVERSATION_SELECT}
      WHERE substr(c.name, 1, ?) = ?
      ORDER BY c.created_at DESC, c.rowid DESC
      LIMIT ?`)
    .all(prefix.length, prefix, limit) as LegacyConversationRow[];
  return rows.map(rowToLegacyConversation);
}

export function unarchiveConversation(name: string): void {
  overdeckDb().prepare(`UPDATE conversations SET archived_at = NULL, spawn_error = NULL WHERE name = ?`).run(name);
}

export function updateConversationCost(name: string, totalCost: number, totalTokens?: number): void {
  overdeckDb().prepare(`UPDATE conversations SET total_cost = ?, total_tokens = COALESCE(?, total_tokens) WHERE name = ?
      AND (total_cost IS NOT ? OR total_tokens IS NOT COALESCE(?, total_tokens)) -- PAN-7189: an equal write keeps the shared rows`)
    .run(totalCost, totalTokens ?? null, name, totalCost, totalTokens ?? null);
}

export function setConversationModel(name: string, model: string): void {
  overdeckDb().prepare(`UPDATE conversations SET model = ? WHERE name = ?`).run(model, name);
}

/** PAN-5465: replace the conversation skill map (PAN-4486); an empty map stores NULL. */
export function setConversationSkillOverrides(name: string, overrides: Record<string, boolean> | null): void {
  overdeckDb().prepare(`UPDATE conversations SET skill_overrides = ? WHERE name = ?`)
    .run(overrides && Object.keys(overrides).length > 0 ? JSON.stringify(overrides) : null, name);
}

export function setConversationEffort(name: string, effort: string | null): void {
  overdeckDb().prepare(`UPDATE conversations SET effort = ? WHERE name = ?`).run(effort, name);
}

export function setConversationHarness(name: string, harness: RuntimeName): void {
  overdeckDb().prepare(`UPDATE conversations SET harness = ? WHERE name = ?`).run(harness, name);
}

/** Set (or clear, with null) the project assignment override for a conversation. */
export function setConversationProjectKey(name: string, projectKey: string | null): void {
  overdeckDb().prepare(`UPDATE conversations SET project_key = ? WHERE name = ?`).run(projectKey, name);
}

/** PAN-6985: set or clear only the issue link; cwd, session and transcript stay as they are. */
export function setConversationIssueId(name: string, issueId: string | null): void {
  overdeckDb().prepare(`UPDATE conversations SET issue_id = ? WHERE name = ?`).run(issueId, name);
}

export function setConversationClaudeSessionId(name: string, claudeSessionId: string): void {
  const db = overdeckDb();
  const id = getConversationUuidByName(name);
  if (!id) return;
  const harness = getConversationByName(name)?.harness ?? 'claude-code';
  // Reserve the writer before reading the locator. A concurrent dashboard commit
  // would otherwise leave a stale WAL snapshot that SQLite cannot upgrade.
  const changed = db.transaction(() => {
    const current = db.prepare(`
      SELECT locator, created_at FROM conversation_files WHERE conversation_id = ?
      ORDER BY (harness = 'claude-code') DESC, created_at DESC, id DESC LIMIT 1
    `).get<{ locator: string; created_at: number }>(id);
    if (current?.locator === claudeSessionId) return false;
    // Strictly newer than the current row so same-millisecond writes still win.
    const now = Math.max(toMillis(), (current?.created_at ?? 0) + 1);
    const updated = db.prepare(`UPDATE conversation_files SET created_at = ? WHERE conversation_id = ? AND locator = ?`)
      .run(now, id, claudeSessionId);
    if (updated.changes === 0) {
      db.prepare(`INSERT INTO conversation_files (conversation_id, harness, locator, created_at) VALUES (?, ?, ?, ?)`)
        .run(id, harness, claudeSessionId, now);
    }
    return true;
  }, 'immediate')();
  if (changed) notifyConversationSessionChanged(name, claudeSessionId);
}

export function updateConversationDeliveryMethod(name: string, method: 'auto' | 'tmux' | null): void {
  overdeckDb()
    .prepare(`UPDATE conversations SET delivery_method = ? WHERE name = ?`)
    .run(method, name);
}
// Repair missing or empty model metadata without overwriting known models.
export function backfillConversationModel(name: string, model: string): void {
  overdeckDb().prepare(`UPDATE conversations SET model = ? WHERE name = ? AND (model IS NULL OR model = '')`).run(model, name);
}

export function updateForkStatus(name: string, status: string | null, error?: string): void {
  overdeckDb()
    .prepare(`UPDATE conversations SET fork_status = ?, fork_error = ? WHERE name = ?`)
    .run(status, error ?? null, name);
}

export function clearConversationFailureState(name: string): void {
  overdeckDb()
    .prepare(`UPDATE conversations SET fork_status = NULL, fork_error = NULL, spawn_error = NULL WHERE name = ?`)
    .run(name);
}

export function getStuckForks(): LegacyConversation[] {
  const rows = overdeckDb()
    .prepare(`${LEGACY_CONVERSATION_SELECT} WHERE c.fork_status IS NOT NULL AND c.fork_status != 'failed' ORDER BY c.created_at ASC`)
    .all() as LegacyConversationRow[];
  return rows.map(rowToLegacyConversation);
}

export function setForkRequest(name: string, json: string): void {
  overdeckDb()
    .prepare(`UPDATE conversations SET fork_request = ? WHERE name = ?`)
    .run(json, name);
}

export function incrementForkRetryCount(name: string): number {
  const db = overdeckDb();
  db.prepare(`UPDATE conversations SET fork_retry_count = fork_retry_count + 1 WHERE name = ?`).run(name);
  const row = db.prepare(`SELECT fork_retry_count FROM conversations WHERE name = ?`).get(name) as
    | { fork_retry_count: number }
    | undefined;
  return row?.fork_retry_count ?? 0;
}

export function updateConversationForkFallbackReason(name: string, reason: string | null): void {
  overdeckDb()
    .prepare(`UPDATE conversations SET fork_fallback_reason = ? WHERE name = ?`)
    .run(reason, name);
}

export function recordConversationHandoff(sourceName: string, targetName: string, docPath: string): LegacyConversation {
  const targetId = getConversationUuidByName(targetName);
  const target = targetId ? getConversationByUuid(targetId) : null;
  if (!targetId || !target) throw new Error(`Handoff target conversation ${targetName} not found`);
  const db = overdeckDb();
  db.prepare(`UPDATE conversations SET handoff_doc_path = ? WHERE id = ?`).run(docPath, targetId);
  db.prepare(`UPDATE conversations SET handoff_target_conv_id = ? WHERE name = ?`).run(targetId, sourceName);
  return getConversationByUuid(targetId) ?? target;
}

export function setClearedToConvId(name: string, convId: number): void {
  const targetUuid = conversationUuidForLegacyId(convId);
  overdeckDb().prepare(`UPDATE conversations SET cleared_to_conv_id = ? WHERE name = ?`).run(targetUuid, name);
}

/** The name of the conversation that went on as this one after a `/clear`, or null. */
export function conversationClearedInto(name: string): string | null {
  return overdeckDb().prepare('SELECT name FROM conversations WHERE cleared_to_conv_id = (SELECT id FROM conversations WHERE name = ?) LIMIT 1').get<{ name: string }>(name)?.name ?? null;
}

/** PAN-8188: from its next start on, this conversation gets no context of the operator, and neither does what is forked from it. */
export function withholdOperatorContext(name: string): void {
  overdeckDb().prepare('UPDATE conversations SET bare_context = 1, skip_claude_md = 1 WHERE name = ?').run(name);
}

export function hasOtherActiveConversationOnTmuxSession(_tmuxSession: string, _excludeName: string): boolean {
  return false;
}

export function updateSpawnError(name: string, error: string | null): void {
  overdeckDb().prepare(`UPDATE conversations SET spawn_error = ? WHERE name = ?`).run(error, name);
}

export function canReplaceTitle(conv: LegacyConversation): boolean {
  if (conv.titleSource === 'manual') return false;
  return conv.titleSource === 'default' || conv.titleSource === 'auto';
}

export function canRefineTitle(conv: LegacyConversation): boolean {
  return conv.titleSource === 'default'
    || conv.titleSource === 'auto'
    || conv.titleSource === 'ai'
    || conv.titleSource === 'ai-refined';
}

export function listFavoritedIds(type: LegacyFavoriteType): string[] {
  const rows = overdeckDb()
    .prepare(`SELECT item_id FROM favorites WHERE type = ?`)
    .all(type) as Array<{ item_id: string }>;
  return rows.map((row) => row.item_id);
}

export function setFavorite(type: LegacyFavoriteType, itemId: string): void {
  overdeckDb()
    .prepare(`INSERT OR IGNORE INTO favorites (type, item_id, created_at) VALUES (?, ?, ?)`)
    .run(type, itemId, toMillis());
}

export function removeFavorite(type: LegacyFavoriteType, itemId: string): void {
  overdeckDb().prepare(`DELETE FROM favorites WHERE type = ? AND item_id = ?`).run(type, itemId);
}

export interface ImportLegacyConversationMapped {
  name: string;
  tmuxSession: string | null;
  status: 'active' | 'ended';
  cwd: string;
  createdAt: number;
  endedAt: number | null;
  lastAttachedAt: number | null;
  sessionFile: string | null;
  claudeSessionId: string | null;
  title: string | null;
  titleSource: string | null;
  titleSeed: string | null;
  totalCost: number;
  totalTokens: number;
  archivedAt: number | null;
  model: string | null;
  effort: string | null;
  forkStatus: string | null;
  forkError: string | null;
  harness: string | null;
  deliveryMethod: string | null;
  spawnError: string | null;
  handoffDocPath: string | null;
  forkFallbackReason: string | null;
  forkRequest: string | null;
  forkRetryCount: number;
}
