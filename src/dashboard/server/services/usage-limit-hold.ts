/**
 * Usage-limit hold (PAN-5856).
 *
 * When the Claude Code account hits its usage limit, every Claude Code session
 * stops at a three-option menu ("Stop and wait for limit to reset" / "Wait
 * here, then continue automatically at …" / "Switch to usage credits") and
 * stays there. This service owns the set of sessions stopped there (the hold
 * set), so the dashboard can show them as one Needs-you decision.
 *
 * Every 30 s it reads the pane of each live Claude Code agent and conversation
 * through the host's terminal backend (`resolveAgentPaneIo`, Herdr or tmux, with
 * the legacy tmux fallback) and parses it with `paneChoiceFromText`. A session
 * whose screen shows the usage-limit menu joins the hold set; the reset instant
 * comes from its transcript when the newest record is a usage-limit error, else
 * from the menu text anchored at the time the session was first seen. Agent
 * enrichment is not used: its pane read is tmux-only on Herdr hosts (PAN-5685).
 *
 * The hold set lives in memory only; a dashboard restart rebuilds it from the
 * panes on the next scan. The service runs in the primary dashboard only. Its
 * shape (module state, a `deps` object with production defaults, a start
 * function and a test reset) follows `backend-restart-recovery.ts` (PAN-5091),
 * whose Needs-you offer and Resume all this copies.
 */
import { Effect } from 'effect';

import {
  getHarnessBehavior,
  indexPanesByAgentKey,
  type UsageLimitHoldEntry,
  type UsageLimitHoldSnapshot,
} from '@overdeck/contracts';

import { listRunningAgents } from '../../../lib/agents.js';
import { resolveJsonlPath } from '../../../lib/agents/transcript-resolver.js';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { withConcurrencyLimit } from '../../../lib/concurrency.js';
import { isSupersededConversation } from '../../../lib/overdeck/conversation-clear-chain.js';
import { listLiveConversationSessions } from '../../../lib/overdeck/conversation-liveness.js';
import { providerErrorFromTranscriptTail, readTranscriptTail } from '../../../lib/overdeck/conversation-provider-error.js';
import {
  conversationSupportsScheduledMessages,
  readConversationUsageLimit,
} from '../../../lib/overdeck/conversation-usage-limit.js';
import { listConversations, type LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { isDeaconGloballyPaused } from '../../../lib/overdeck/control-settings.js';
import { paneChoiceFromText } from '../../../lib/session-pane-choice.js';
import { resolveAgentPaneIo } from '../../../lib/terminal-backends/agent-pane-io.js';
import type { TerminalBackend } from '../../../lib/terminal-backends/types.js';
import { holdResumeMode, resolveHoldResetAt, usageLimitWindowOf } from '../../../lib/usage-limit-hold.js';
import { getBackendPanes } from './backend-inventory.js';

/** How often the hold set is rebuilt from the panes. */
export const USAGE_LIMIT_HOLD_TICK_MS = 30_000;
/** Pane reads in flight at once (NFR-2). */
export const PANE_READ_CONCURRENCY = 4;
/** A `failed` entry is listed this long after its last attempt, then dropped. */
export const FAILED_ENTRY_TTL_MS = 60 * 60_000;
/** Screen lines read per pane: enough for the limit line above the menu. */
const PANE_READ_LINES = 90;

/** The env switch that turns off automatic resumes only (D12). */
export const DISABLE_AUTO_RESUME_ENV = 'OVERDECK_DISABLE_USAGE_LIMIT_AUTO_RESUME';

export interface LiveHoldAgent {
  readonly id: string;
  readonly issueId: string | null;
  readonly role: string | null;
  readonly workspace: string | null;
}

export interface TranscriptLimit {
  readonly resetsAt: string | null;
  readonly window: string | null;
  readonly source: 'quota-limits' | 'message-text' | null;
}

export interface UsageLimitHoldDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Live Claude Code agents; may throw, which skips the whole scan. */
  listLiveAgents: () => Promise<LiveHoldAgent[]>;
  /** Live Claude Code conversations; may throw, which skips the whole scan. */
  listLiveConversations: () => Promise<LegacyConversation[]>;
  /** The session's screen; a throw means the pane could not be read. */
  readPane: (session: string, kind: 'agent' | 'conversation') => Promise<string>;
  readAgentTranscriptLimit: (agentId: string, workspace: string | null) => Promise<TranscriptLimit | null>;
  readConversationTranscriptLimit: (conv: LegacyConversation) => Promise<TranscriptLimit | null>;
  isFrozen: () => boolean;
}

/** One held session and the facts the service keeps beside the contract entry. */
interface HoldRecord {
  readonly entry: UsageLimitHoldEntry;
  /** When the last resume attempt for this entry ended (the `failed` TTL counts from it). */
  readonly lastAttemptAtMs: number | null;
}

/** A live session the scan reads. */
interface ScanSubject {
  readonly session: string;
  readonly kind: 'agent' | 'conversation';
  readonly agent?: LiveHoldAgent;
  readonly conversation?: LegacyConversation;
}

async function listLiveClaudeAgents(): Promise<LiveHoldAgent[]> {
  const agents = await Effect.runPromise(listRunningAgents());
  const panes = await getBackendPanes();
  // The live filter of agent-enrichment-service.ts: a live pane and a stored
  // running/starting status (a stopped agent's pane can outlive the stop on Herdr).
  const livePaneIds = new Set(
    [...indexPanesByAgentKey(panes)].filter(([, pane]) => pane.state !== 'exited').map(([key]) => key),
  );
  return agents
    .filter((agent) => livePaneIds.has(agent.id) && (agent.status === 'running' || agent.status === 'starting'))
    .filter((agent) => !agent.id.startsWith('conv-'))
    .filter((agent) => getHarnessBehavior(agent.harness ?? 'claude-code').transcriptKind === 'claude-jsonl')
    .map((agent) => ({
      id: agent.id,
      issueId: agent.issueId || null,
      role: agent.role ?? null,
      workspace: agent.workspace || null,
    }));
}

async function listLiveClaudeConversations(): Promise<LegacyConversation[]> {
  // The live filter of getConversationsPendingInputFeed (conversation-reads.ts),
  // whose route passes listLiveConversationSessions as listSessionNames.
  const live = new Set((await listLiveConversationSessions()) ?? []);
  return listConversations({ limit: 1000 }).filter(
    (conv) =>
      !conv.forkStatus &&
      !isSupersededConversation(conv) &&
      live.has(conv.tmuxSession) &&
      conversationSupportsScheduledMessages(conv),
  );
}

/**
 * The session's screen through the host's terminal backend. Agents and
 * conversations both keep the legacy tmux fallback: membership already needs a
 * live session, and a legacy tmux conversation on a Herdr host counts as live.
 */
export async function readHoldPane(session: string, backend?: TerminalBackend): Promise<string> {
  return (await resolveAgentPaneIo(session, backend)).read(PANE_READ_LINES);
}

async function readAgentTranscriptLimit(agentId: string, workspace: string | null): Promise<TranscriptLimit | null> {
  const path = await resolveJsonlPath(agentId, workspace ?? '');
  if (!path) return null;
  const tail = await readTranscriptTail(path);
  if (!tail) return null;
  return providerErrorFromTranscriptTail(tail.text, tail.cutFirstLine)?.usageLimit ?? null;
}

async function readConversationTranscriptLimit(conv: LegacyConversation): Promise<TranscriptLimit | null> {
  const limit = await readConversationUsageLimit(conv);
  return limit ? { resetsAt: limit.resetsAt, window: limit.window, source: limit.source } : null;
}

const defaultDeps: UsageLimitHoldDeps = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  listLiveAgents: listLiveClaudeAgents,
  listLiveConversations: listLiveClaudeConversations,
  readPane: (session) => readHoldPane(session),
  readAgentTranscriptLimit,
  readConversationTranscriptLimit,
  isFrozen: isDeaconGloballyPaused,
};

let deps: UsageLimitHoldDeps = defaultDeps;
/** The hold set, keyed by terminal session. A state change replaces the record. */
const holds = new Map<string, HoldRecord>();
let started = false;
let timer: ReturnType<typeof setInterval> | null = null;
let ticking = false;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function subjectsOf(agents: readonly LiveHoldAgent[], conversations: readonly LegacyConversation[]): ScanSubject[] {
  return [
    ...agents.map((agent): ScanSubject => ({ session: agent.id, kind: 'agent', agent })),
    ...conversations.map((conversation): ScanSubject => ({
      session: conversation.tmuxSession,
      kind: 'conversation',
      conversation,
    })),
  ];
}

async function readTranscriptLimit(subject: ScanSubject): Promise<TranscriptLimit | null> {
  try {
    if (subject.agent) return await deps.readAgentTranscriptLimit(subject.agent.id, subject.agent.workspace);
    if (subject.conversation) return await deps.readConversationTranscriptLimit(subject.conversation);
  } catch (error) {
    console.warn(`[usage-limit-hold] transcript read failed for ${subject.session}: ${errorText(error)}`);
  }
  return null;
}

/** A new entry for a session first seen at the menu (FR-2). */
async function newEntry(
  subject: ScanSubject,
  usageLimit: { headline: string; resetsAt: string | null },
): Promise<UsageLimitHoldEntry> {
  const sinceMs = deps.now();
  const transcript = await readTranscriptLimit(subject);
  const reset = resolveHoldResetAt({ transcript, paneResetsText: usageLimit.resetsAt, firstSeenAtMs: sinceMs });
  const shared = {
    session: subject.session,
    window: usageLimitWindowOf(transcript?.window ?? null, usageLimit.headline),
    headline: usageLimit.headline,
    resetsAt: reset.resetsAt,
    resetsAtText: usageLimit.resetsAt,
    resetSource: reset.source,
    since: new Date(sinceMs).toISOString(),
    state: 'blocked' as const,
    lastError: null,
  };
  if (subject.agent) {
    const { id, issueId, role } = subject.agent;
    return {
      ...shared,
      id,
      kind: 'agent',
      label: [issueId ?? id, role].filter(Boolean).join(' '),
      issueId,
      role,
      resumeMode: holdResumeMode({ kind: 'agent' }),
    };
  }
  const conv = subject.conversation!;
  return {
    ...shared,
    id: conv.name,
    kind: 'conversation',
    label: conv.title || conv.name,
    issueId: conv.issueId ?? null,
    role: null,
    resumeMode: holdResumeMode({ kind: 'conversation', tmuxSession: conv.tmuxSession, laneKey: conv.laneKey ?? null }),
  };
}

/**
 * Rebuild the hold set from the live panes (FR-1). A record that changed while
 * the panes were read (a resume run moved it) is left alone: the read is older
 * than the change.
 */
export async function scanUsageLimitHolds(): Promise<void> {
  let subjects: ScanSubject[];
  try {
    subjects = subjectsOf(await deps.listLiveAgents(), await deps.listLiveConversations());
  } catch (error) {
    console.warn(`[usage-limit-hold] live session list failed; scan skipped: ${errorText(error)}`);
    return;
  }
  const seen = new Map(holds);
  const reads = await withConcurrencyLimit(
    subjects.map((subject) => async () => {
      try {
        return { subject, screen: await deps.readPane(subject.session, subject.kind) };
      } catch {
        return { subject, screen: null };
      }
    }),
    PANE_READ_CONCURRENCY,
  );

  const live = new Set(subjects.map((subject) => subject.session));
  for (const [session, record] of seen) {
    if (!live.has(session) && record.entry.state === 'blocked' && holds.get(session) === record) holds.delete(session);
  }

  const created: Array<Promise<void>> = [];
  for (const { subject, screen } of reads) {
    if (screen === null) continue; // Unreadable: keep what is there, create nothing.
    const before = seen.get(subject.session);
    if (holds.get(subject.session) !== before) continue;
    if (before?.entry.state === 'answering') continue;
    const usageLimit = paneChoiceFromText(screen)?.usageLimit;
    if (!usageLimit) {
      if (before?.entry.state === 'blocked') holds.delete(subject.session);
      continue;
    }
    if (before?.entry.state === 'blocked' && before.entry.headline === usageLimit.headline) continue;
    created.push(
      newEntry(subject, usageLimit).then((entry) => {
        if (holds.get(subject.session) === before) holds.set(subject.session, { entry, lastAttemptAtMs: null });
      }),
    );
  }
  await Promise.all(created);

  const nowMs = deps.now();
  for (const [session, record] of holds) {
    if (record.entry.state !== 'failed') continue;
    const sinceMs = record.lastAttemptAtMs ?? Date.parse(record.entry.since);
    if (nowMs - sinceMs > FAILED_ENTRY_TTL_MS) holds.delete(session);
  }
}

function autoResumeEnabled(): boolean {
  return process.env[DISABLE_AUTO_RESUME_ENV] !== '1' && !deps.isFrozen();
}

/** The hold set for `GET /api/usage-limit-hold` (FR-3). */
export function getUsageLimitHoldSnapshot(): UsageLimitHoldSnapshot {
  const entries = [...holds.values()]
    .map((record) => record.entry)
    .sort((a, b) => a.since.localeCompare(b.since) || a.id.localeCompare(b.id));
  return { entries, run: null, autoResumeEnabled: autoResumeEnabled() };
}

async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    await scanUsageLimitHolds();
  } catch (error) {
    console.warn(`[usage-limit-hold] tick failed: ${errorText(error)}`);
  } finally {
    ticking = false;
  }
}

/** Start the scan in the primary dashboard. False in a peer dashboard or when already started. */
export function startUsageLimitHold(overrides: Partial<UsageLimitHoldDeps> = {}): boolean {
  if (isPeerDashboardProcess() || started) return false;
  started = true;
  deps = { ...defaultDeps, ...overrides };
  void tick();
  timer = setInterval(() => void tick(), USAGE_LIMIT_HOLD_TICK_MS);
  timer.unref?.();
  return true;
}

/** Test seam: forget all state and restore the default deps. */
export function _resetUsageLimitHoldForTests(overrides: Partial<UsageLimitHoldDeps> = {}): void {
  if (timer) clearInterval(timer);
  timer = null;
  started = false;
  ticking = false;
  holds.clear();
  deps = { ...defaultDeps, ...overrides };
}
