/**
 * Fork from here (PAN-5852 D-21, D-22, D-27): fork a conversation through one of its
 * responses. `POST /api/conversations/:name/summary-fork` with `throughMessageId`
 * resolves the cut here, pins the successor to the source's model, harness and cwd,
 * and runs the source harness's tier:
 *  - Claude: the plain fork copies the transcript up to the cut (conversation-forks.ts);
 *  - Pi: a cut copy of the Pi session, resumed by id;
 *  - fresh-replay: a fresh session seeded with the kept history.
 * The source conversation is never changed. This module never imports
 * conversation-forks.ts (the pipeline passes its steps in), which keeps the import
 * graph acyclic.
 */
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import type { ChatMessage, WorkLogEntry } from '@overdeck/contracts';

import { getAgentDir } from '../agents/agent-state-read.js';
import { resolveCodexRolloutPath } from '../agents/transcript-resolver.js';
import { postCodexHostOp, type HostOpOutcome } from '../codex/app-server-client.js';
import { CODEX_FORK_FROM_FILE } from '../codex/app-server-host-rewind.js';
import { getOverdeckHome } from '../paths.js';
import { readConversationRows, type ConversationRows } from '../conversations/conversation-rows.js';
import { getTranscriptAdapter } from '../conversations/transcript-adapter.js';
import { renderKeptHistorySeed } from '../conversations/kept-history-seed.js';
import { conversationBusy, isStale, messageEligibility, REWIND_REASONS } from '../conversations/rewind-eligibility.js';
import { copyPiSessionBefore } from '../conversations/rewind-transcript.js';
import { getHarnessBehavior } from '../runtimes/behavior.js';
import { piSessionsRoot } from '../runtimes/storage/pi.js';
import type { ConversationRewindTier } from '@overdeck/contracts';
import {
  markConversationActive,
  setConversationClaudeSessionId,
  updateForkStatus,
  type LegacyConversation as Conversation,
} from './conversations.js';

export const FORK_MESSAGE_GONE = 'The forked message is no longer in the source conversation.';

export interface ForkCutAt {
  throughMessageId: string;
  /** The first row the fork does not keep, or null when the response ends the last turn. */
  cut: { rowId: string; userOrdinal: number } | null;
  /** The 1-based position of the user row that started the response's turn (Codex maps it to a turn id). */
  responseUserOrdinal: number;
  tier: ConversationRewindTier;
  /** The kept history as a seed, for the fresh-replay tier. */
  seed?: string;
}

/** The 1-based position of the row among the parse's user rows (a Codex parse's user rows are its codex-user-@ rows). */
function userOrdinalAt(rows: readonly ChatMessage[], index: number): number {
  return rows.slice(0, index + 1).filter((row) => row.role === 'user').length;
}

function keptWorkLog(workLog: readonly WorkLogEntry[], cut: ChatMessage | undefined): WorkLogEntry[] {
  if (!cut) return [...workLog];
  const cutMs = Date.parse(cut.createdAt);
  return workLog.filter((entry) => Date.parse(entry.createdAt) < cutMs);
}

/** Builds the cut for a response already known to be in `rows`; null when it is not. */
export function forkCutFromRows(source: Pick<Conversation, 'harness'>, rows: ConversationRows, throughMessageId: string): ForkCutAt | null {
  const harness = source.harness ?? 'claude-code';
  const index = rows.messages.findIndex((row) => row.id === throughMessageId);
  if (index < 0) return null;
  const nextUser = rows.messages.findIndex((row, rowIndex) => rowIndex > index && row.role === 'user');
  const cutRow = nextUser < 0 ? undefined : rows.messages[nextUser];
  const tier = getHarnessBehavior(harness).capabilities.conversationRewind;
  const kept = cutRow ? rows.messages.slice(0, nextUser) : rows.messages;
  return {
    throughMessageId,
    cut: cutRow ? { rowId: cutRow.id, userOrdinal: userOrdinalAt(rows.messages, nextUser) } : null,
    responseUserOrdinal: userOrdinalAt(rows.messages, index),
    tier,
    ...(tier === 'fresh-replay' ? { seed: renderKeptHistorySeed(kept, undefined, keptWorkLog(rows.workLog, cutRow)) } : {}),
  };
}

/** Recovery: re-locate the cut in the source as it is now, with no staleness check. */
export async function locateForkCut(source: Conversation, throughMessageId: string): Promise<ForkCutAt | null> {
  const rows = await readConversationRows(source);
  return rows ? forkCutFromRows(source, rows, throughMessageId) : null;
}

export type ForkCutResolution =
  | { ok: true; cutAt: ForkCutAt }
  | { ok: false; status: number; body: { error: string; code: string } };

/** D-4, D-6: the fork-from-here checks against the source's current parse. */
export async function resolveForkCutAt(
  conv: Conversation,
  throughMessageId: string,
  expectedLastRowId: string | null,
  deps: { readRows?: typeof readConversationRows; busy?: (conv: Conversation, rows: ConversationRows) => Promise<boolean> } = {},
): Promise<ForkCutResolution> {
  const rows = await (deps.readRows ?? readConversationRows)(conv);
  if (!rows) return { ok: false, status: 422, body: { error: REWIND_REASONS.notInParse, code: 'ineligible' } };
  if (isStale(rows.messages, expectedLastRowId)) return { ok: false, status: 409, body: { error: REWIND_REASONS.staleFork, code: 'stale' } };
  const busy = await (deps.busy ?? ((target: Conversation, current: ConversationRows) => conversationBusy(target, current)))(conv, rows);
  const verdict = messageEligibility({
    action: 'fork', rows: rows.messages, messageId: throughMessageId, harness: conv.harness ?? 'claude-code', conv, busy, compactBoundaries: rows.compactBoundaries,
  });
  if (!verdict.ok) return { ok: false, status: verdict.code === 'busy' ? 409 : 422, body: { error: verdict.reason, code: verdict.code } };
  const cutAt = forkCutFromRows(conv, rows, throughMessageId);
  return cutAt ? { ok: true, cutAt } : { ok: false, status: 422, body: { error: FORK_MESSAGE_GONE, code: 'ineligible' } };
}

const CLIENT_FORK_FIELDS = ['forkMode', 'plain', 'fresh', 'hold', 'focus', 'cwd', 'model', 'harness', 'issueId', 'title', 'allowPrimary'] as const;

/**
 * D-21, D-22: the summary-fork body for a fork through a response. Client mode, cwd,
 * model, harness, focus and hold are ignored; the successor runs where and as the
 * source does, keeps its parent link and inherited issue, and is titled
 * "Fork: <source title>". A Claude source forks plain; every other source uses the
 * summary row shape, and the pipeline runs its tier instead of summarizing.
 */
export function forkThroughBody(body: Record<string, unknown>, source: Conversation): Record<string, unknown> {
  const next: Record<string, unknown> = { ...body };
  for (const field of CLIENT_FORK_FIELDS) delete next[field];
  next['forkMode'] = getTranscriptAdapter(source.harness ?? undefined).supportsPlainForkAsSource ? 'plain' : 'summary';
  next['title'] = `Fork: ${source.title || source.name}`;
  if (source.model) next['model'] = source.model;
  if (source.harness) next['harness'] = source.harness;
  return next;
}

/** True when the pipeline hands this fork to runForkThrough (every source but Claude). */
export function forkThroughOwnsPipeline(parent: Pick<Conversation, 'harness'>): boolean {
  return !getTranscriptAdapter(parent.harness ?? undefined).supportsPlainForkAsSource;
}

export interface ForkThroughDeps {
  ensureForkSessionReady: (conv: Conversation, sessionId: string, resume: boolean) => Promise<void>;
  deliverForkSeed: (conv: Conversation, seed: string, caller: string) => Promise<void>;
  /** Codex: an op on the source conversation's app-server host (defaults to postCodexHostOp). */
  postHostOp?: (agentId: string, body: Record<string, unknown>) => Promise<HostOpOutcome>;
  /** Codex: the source thread's rollout file (defaults to resolveCodexRolloutPath). */
  resolveRolloutPath?: (agentId: string) => Promise<string | null>;
}

/**
 * D-22, Codex: the source host maps the response's turn to a turn id (a fresh
 * app-server has not loaded the source thread); the fork's host then opens its owner
 * thread with thread/fork from the handshake file this writes.
 */
async function prepareCodexForkFrom(conv: Conversation, parentConv: Conversation, cutAt: ForkCutAt, deps: ForkThroughDeps): Promise<void> {
  const threadId = (await readFile(join(getAgentDir(parentConv.tmuxSession), 'codex-thread-id'), 'utf-8').catch(() => '')).trim();
  if (!threadId) throw new Error('Source Codex thread not found');
  const path = await (deps.resolveRolloutPath ?? ((agentId: string) => resolveCodexRolloutPath(agentId)))(parentConv.tmuxSession);
  if (!path) throw new Error('Source Codex rollout not found');
  const outcome = await (deps.postHostOp ?? ((agentId: string, body: Record<string, unknown>) => postCodexHostOp(agentId, body, { overdeckHome: getOverdeckHome() })))(
    parentConv.tmuxSession,
    { op: 'turn-id', userOrdinal: cutAt.responseUserOrdinal },
  );
  if (!outcome.ok) throw new Error(`The source Codex host did not answer: ${outcome.message}`);
  const lastTurnId = outcome.response.body['turnId'];
  if (outcome.response.status !== 200 || typeof lastTurnId !== 'string' || !lastTurnId) {
    const reason = outcome.response.body['error'];
    throw new Error(typeof reason === 'string' ? reason : `The source Codex host could not map the response to a turn (HTTP ${outcome.response.status})`);
  }
  const forkDir = getAgentDir(conv.tmuxSession);
  await mkdir(forkDir, { recursive: true, mode: 0o700 });
  await writeFile(join(forkDir, CODEX_FORK_FROM_FILE), JSON.stringify({ threadId, path, lastTurnId }), { mode: 0o600 });
}

/** D-22: the Pi and fresh-replay tiers of a fork through a response. */
export async function runForkThrough(
  conv: Conversation,
  parentConv: Conversation,
  sessionId: string,
  cutAt: ForkCutAt,
  parentSessionFile: string,
  deps: ForkThroughDeps,
): Promise<void> {
  updateForkStatus(conv.name, 'spawning');
  if (cutAt.tier === 'transcript-copy') {
    // Pi: a cut copy under the fork's own session dir, resumed by its id.
    const copied = await copyPiSessionBefore(parentSessionFile, piSessionsRoot(getAgentDir(conv.tmuxSession)), cutAt.cut?.rowId ?? null);
    setConversationClaudeSessionId(conv.name, copied.sessionId);
    await deps.ensureForkSessionReady({ ...conv, claudeSessionId: copied.sessionId }, copied.sessionId, true);
    markConversationActive(conv.name);
    updateForkStatus(conv.name, null);
    return;
  }
  if (cutAt.tier === 'native-revert') {
    await prepareCodexForkFrom(conv, parentConv, cutAt, deps);
    await deps.ensureForkSessionReady(conv, sessionId, false);
    markConversationActive(conv.name);
    updateForkStatus(conv.name, null);
    return;
  }
  if (cutAt.tier === 'fresh-replay') {
    await deps.ensureForkSessionReady(conv, sessionId, false);
    await deps.deliverForkSeed(conv, cutAt.seed ?? '', 'fork-from-here');
    return;
  }
  throw new Error(`Fork from here does not support the ${parentConv.harness ?? 'claude-code'} harness yet.`);
}
