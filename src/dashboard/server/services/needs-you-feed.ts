/**
 * This machine's Needs-You feed for linked machines (PAN-4651 FR-5, D-4651-15;
 * absorbs PAN-4405).
 *
 * `buildNeedsYou()` answers `GET /api/machines/needs-you`: the conversations
 * with an open blocking surface (the same rows `GET
 * /api/conversations/pending-input` serves this machine's own Needs-You) and
 * the agents with pending input, plus `hash` (first 16 hex of SHA-256 over the
 * rest). One build serves every caller for 5 s. The hash rides in the link
 * heartbeat as `needsYouHash`: the heartbeat takes the last computed value
 * synchronously while a refresh runs in the background, so a beat never waits.
 * A failed conversation read keeps the last successful list (PAN-5048).
 */
import { createHash } from 'node:crypto';

import { createSettledTtlPromiseCache } from '../../../lib/concurrency.js';
import { isCodexHooksReviewToolUseId } from '../../../lib/overdeck/conversation-delivery.js';
import type { ConversationReadResult } from '../../../lib/overdeck/conversation-reads.js';
import { type AgentPendingRow, type NeedsYouAgent, readAgentSnapshots } from './agent-snapshots-access.js';

export type { NeedsYouAgent } from './agent-snapshots-access.js';

export const NEEDS_YOU_CACHE_MS = 5_000;

export interface NeedsYouFeed {
  hash: string;
  conversations: unknown[];
  agents: NeedsYouAgent[];
}

export interface NeedsYouDeps {
  conversations: () => Promise<unknown[]>;
  agents: () => Promise<ReadonlyArray<AgentPendingRow>>;
  now: () => number;
}

// PAN-6440: single-flight while pending (whatever its age), NEEDS_YOU_CACHE_MS once settled, and
// 0 for a failed read (status set), so a failure is never served twice.
const conversationReadCache = createSettledTtlPromiseCache<'conversations', ConversationReadResult>(
  NEEDS_YOU_CACHE_MS,
  () => Date.now(),
  (read) => (read.status === undefined ? NEEDS_YOU_CACHE_MS : 0),
);

async function readConversationFeedUncached(): Promise<ConversationReadResult> {
  const [{ getConversationsPendingInputFeed }, { conversationReadDependencies }] = await Promise.all([
    import('../../../lib/overdeck/conversation-reads.js'),
    import('../routes/conversations.js'),
  ]);
  return getConversationsPendingInputFeed(conversationReadDependencies);
}

/**
 * The pending-input conversation feed, shared by buildNeedsYou() and the push service
 * (PAN-6440). One read in flight at a time; a settled success is reused for NEEDS_YOU_CACHE_MS;
 * a failed read keeps its status and is not reused.
 */
export function readConversationsPendingInputShared(): Promise<ConversationReadResult> {
  return conversationReadCache('conversations', readConversationFeedUncached);
}

/** PAN-7177: a read from now on is new, or joins the one in flight. */
export function dropSettledConversationsPendingInput(): void {
  conversationReadCache.invalidate('conversations');
}

/** Wake path: drop the entry, in flight or settled, so the next read reflects the new state. */
export function invalidateConversationsPendingInputShared(): void {
  conversationReadCache.invalidate('conversations', { includeInFlight: true });
}

/** PAN-5048: the last successful conversation list; a failed read is no evidence that a question was answered. */
let lastGoodConversations: unknown[] = [];
let lastGoodAt = 0;

async function pendingConversations(): Promise<unknown[]> {
  const read = await readConversationsPendingInputShared();
  // PAN-6440: a successful ConversationReadResult has no status; only failures set one.
  if (read.status === undefined && Array.isArray(read.body)) {
    lastGoodConversations = read.body;
    lastGoodAt = Date.now();
  }
  return lastGoodConversations;
}

/** The longest a conversation list waits for the pane sweep behind the feed (PAN-5805). */
const APPROVAL_WAITS_MAX_WAIT_MS = 500;
const APPROVAL_WAITS_FRESH_MS = 15_000;
/** Past this, a feed that keeps failing says nothing about who waits now. */
const APPROVAL_WAITS_MAX_AGE_MS = 60_000;

/**
 * PAN-7057: conversation name → when its tool call began waiting for approval,
 * from the shared pending-input feed. A recent feed answers at once and is
 * refreshed behind the caller. An older one is awaited briefly, so a reader
 * after a quiet spell gets the current state when the sweep is quick, and the
 * last good feed when it is not.
 */
export async function conversationApprovalWaits(): Promise<ReadonlyMap<string, string>> {
  const refresh = pendingConversations();
  refresh.catch(() => undefined);
  if (Date.now() - lastGoodAt >= APPROVAL_WAITS_FRESH_MS) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, APPROVAL_WAITS_MAX_WAIT_MS); });
    await Promise.race([refresh.catch(() => undefined), limit]);
    clearTimeout(timer);
  }
  const waits = new Map<string, string>();
  if (Date.now() - lastGoodAt > APPROVAL_WAITS_MAX_AGE_MS) return waits;
  for (const row of lastGoodConversations as Array<{ name: string; pendingPermission?: { since: string }; pendingAskUserQuestion?: { toolUseId?: string; askedAt?: string } }>) {
    const codex = row.pendingAskUserQuestion;
    const since = row.pendingPermission?.since
      ?? (codex?.toolUseId?.startsWith('codex-approval:') && !isCodexHooksReviewToolUseId(codex.toolUseId) ? codex.askedAt : undefined);
    if (since) waits.set(row.name, since);
  }
  return waits;
}

export const defaultNeedsYouDeps: NeedsYouDeps = { conversations: pendingConversations, agents: readAgentSnapshots, now: Date.now };

export function needsYouHash(feed: Omit<NeedsYouFeed, 'hash'>): string {
  return createHash('sha256').update(JSON.stringify(feed)).digest('hex').slice(0, 16);
}

let cached: { at: number; feed: Promise<NeedsYouFeed> } | null = null;
let lastHash: string | undefined;

async function build(deps: NeedsYouDeps): Promise<NeedsYouFeed> {
  const [conversations, agents] = await Promise.all([deps.conversations(), deps.agents()]);
  const pending = agents
    .filter((agent) => (agent.pendingInputKinds?.length ?? 0) > 0)
    .map((agent) => ({ id: agent.id, issueId: agent.issueId ?? null, pendingInputKinds: [...(agent.pendingInputKinds ?? [])], ...(agent.approvalWaitingSince ? { approvalWaitingSince: agent.approvalWaitingSince } : {}) }))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
  const body = { conversations, agents: pending };
  const hash = needsYouHash(body);
  lastHash = hash;
  return { hash, ...body };
}

export function buildNeedsYou(deps: NeedsYouDeps = defaultNeedsYouDeps): Promise<NeedsYouFeed> {
  const now = deps.now();
  if (cached && now - cached.at < NEEDS_YOU_CACHE_MS) return cached.feed;
  const feed = build(deps);
  cached = { at: now, feed };
  feed.catch(() => { if (cached?.feed === feed) cached = null; });
  return feed;
}

/** The heartbeat's `needsYouHash`: the last computed hash at once, refreshed in the background. */
export function needsYouHashForHeartbeat(deps: NeedsYouDeps = defaultNeedsYouDeps): string | undefined {
  void buildNeedsYou(deps).catch(() => undefined);
  return lastHash;
}

export function _resetNeedsYouForTests(): void {
  cached = null;
  lastHash = undefined;
  lastGoodConversations = [];
  lastGoodAt = 0;
  invalidateConversationsPendingInputShared();
}
