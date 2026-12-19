/**
 * Usage-limit hold sources (PAN-6057 WI-10): which live sessions the hold
 * scans, and how each one's usage limit is found.
 *
 * Every harness with a detection kind (`usageLimitDetectionFor`) is scanned.
 * Claude Code shows a usage-limit menu, read from the pane (`pane-menu`, the
 * PAN-5856 path); without the menu its transcript can still end in a limit
 * record (a Kimi model's 403, or a menu the operator answered). Codex and ACP
 * (OpenCode, Grok) are read from the transcript only. Kimi Code prints the
 * error to the pane only (`pane-text`).
 *
 * Each detection carries a limit key, its identity: the menu headline, the
 * limit record's timestamp, or the pane line. The hold keeps an entry while
 * the key stays the same and starts a new entry when it changes (D-6).
 *
 * Split from `usage-limit-hold.ts` so that service stays the resume engine.
 */
import { Effect } from 'effect';

import {
  indexPanesByAgentKey,
  planUsageProviderForModel,
  type PlanUsageProviderId,
  type UsageLimitDetectionKind,
  type UsageLimitHoldEntry,
} from '@overdeck/contracts';

import { emitActivityEntryOnce, emitActivityTts } from '../../../lib/activity-logger.js';
import { listRunningAgents } from '../../../lib/agents.js';
import { resolveAgentTranscriptCandidate } from '../../../lib/agents/transcript-resolver.js';
import { isSupersededConversation } from '../../../lib/overdeck/conversation-clear-chain.js';
import { listLiveConversationSessions } from '../../../lib/overdeck/conversation-liveness.js';
import type { ConversationUsageLimit } from '../../../lib/overdeck/conversation-provider-error.js';
import { resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { listConversationTriage, type ConversationTriage } from '../../../lib/overdeck/conversation-triage-store.js';
import {
  readUsageLimitFromTranscript,
  usageLimitDetectionFor,
  type TranscriptUsageLimitDetection,
  type UsageLimitDetection,
} from '../../../lib/overdeck/conversation-usage-limit.js';
import { isVaultBrowseConversation } from '../../../lib/overdeck/conversation-vault-rows.js';
import { listConversations, type LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { readPlanUsageConfig } from '../../../lib/plan-usage/config.js';
import { holdResumeMode, resolveHoldResetAt, usageLimitWindowOf } from '../../../lib/usage-limit-hold.js';
import type { TranscriptCandidateKind } from '../../../lib/session-history.js';
import { getBackendPanes } from './backend-inventory.js';

export interface LiveHoldAgent {
  readonly id: string;
  readonly issueId: string | null;
  readonly role: string | null;
  readonly workspace: string | null;
  /** PAN-6057: absent means Claude Code (the PAN-5856 default). */
  readonly harness?: string | null;
  readonly model?: string | null;
}

/** A transcript's usage limit; `errorAt` (the record's timestamp) is the limit key. */
export interface TranscriptLimit {
  readonly resetsAt: string | null;
  readonly window: string | null;
  readonly source: ConversationUsageLimit['source'];
  readonly errorAt?: string;
  readonly message?: string;
  readonly variant?: ConversationUsageLimit['variant'];
}

/** What one scan found for one session. */
export type HoldDetection =
  | { readonly kind: 'pane-menu'; readonly key: string; readonly headline: string; readonly resetsAtText: string | null }
  | { readonly kind: 'transcript'; readonly key: string; readonly limit: TranscriptLimit }
  | { readonly kind: 'pane-text'; readonly key: string; readonly line: string };

/** A live session the scan reads. */
export interface ScanSubject {
  readonly session: string;
  readonly kind: 'agent' | 'conversation';
  readonly detection: UsageLimitDetection;
  readonly harness: string | null;
  readonly model: string | null;
  readonly agent?: LiveHoldAgent;
  readonly conversation?: LegacyConversation;
}

/** Who the session is, for the resume mode (WI-11). */
export type ModeSubject = Parameters<typeof holdResumeMode>[0];

/** The live sessions whose harness has usage-limit detection, as scan subjects. */
export function subjectsOf(agents: readonly LiveHoldAgent[], conversations: readonly LegacyConversation[]): ScanSubject[] {
  const subjects: ScanSubject[] = [];
  for (const agent of agents) {
    const detection = usageLimitDetectionFor(agent.harness as Parameters<typeof usageLimitDetectionFor>[0]);
    if (detection) subjects.push({ session: agent.id, kind: 'agent', detection, harness: agent.harness ?? null, model: agent.model ?? null, agent });
  }
  for (const conversation of conversations) {
    const detection = usageLimitDetectionFor(conversation.harness);
    if (!detection) continue;
    subjects.push({
      session: conversation.tmuxSession,
      kind: 'conversation',
      detection,
      harness: conversation.harness ?? null,
      model: conversation.model ?? null,
      conversation,
    });
  }
  return subjects;
}

export function modeSubjectOf(subject: ScanSubject): ModeSubject {
  const conv = subject.conversation;
  return conv ? { kind: 'conversation', tmuxSession: conv.tmuxSession, laneKey: conv.laneKey ?? null } : { kind: 'agent' };
}

export async function listLiveHoldAgents(): Promise<LiveHoldAgent[]> {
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
    .filter((agent) => usageLimitDetectionFor(agent.harness) !== null)
    .map((agent) => ({
      id: agent.id,
      issueId: agent.issueId || null,
      role: agent.role ?? null,
      workspace: agent.workspace || null,
      harness: agent.harness ?? null,
      model: agent.model || null,
    }));
}

/**
 * Whether the operator has put a conversation aside: settled, or snoozed until a time
 * still ahead. The hold neither lists nor types into those (security review); a
 * conversation snoozed until its reset is scanned again once the snooze ends.
 */
export function isSetAside(triage: Pick<ConversationTriage, 'settledAt' | 'snoozedUntil'> | undefined, nowMs: number): boolean {
  if (!triage) return false;
  if (triage.settledAt) return true;
  return triage.snoozedUntil !== null && Date.parse(triage.snoozedUntil) > nowMs;
}

export async function listLiveHoldConversations(): Promise<LegacyConversation[]> {
  // The live filter of getConversationsPendingInputFeed (conversation-reads.ts),
  // whose route passes listLiveConversationSessions as listSessionNames.
  // Unknown liveness (the backend did not answer) is not "nothing is live":
  // throw, so the scan is skipped and every entry kept.
  const sessions = await listLiveConversationSessions();
  if (sessions === null) throw new Error('conversation liveness is unknown');
  const live = new Set(sessions);
  const candidates = listConversations({ limit: 1000 }).filter(
    (conv) =>
      !conv.forkStatus &&
      !isSupersededConversation(conv) &&
      !isVaultBrowseConversation(conv) &&
      live.has(conv.tmuxSession) &&
      usageLimitDetectionFor(conv.harness) !== null,
  );
  const triage = listConversationTriage(candidates.map((conv) => conv.name));
  const nowMs = Date.now();
  return candidates.filter((conv) => !isSetAside(triage.get(conv.name), nowMs));
}

const CANDIDATE_DETECTION: Partial<Record<TranscriptCandidateKind, TranscriptUsageLimitDetection>> = {
  claude: 'claude',
  codex: 'codex',
  acp: 'acp',
};

function toTranscriptLimit(limit: Awaited<ReturnType<typeof readUsageLimitFromTranscript>>): TranscriptLimit | null {
  if (!limit) return null;
  return {
    resetsAt: limit.resetsAt,
    window: limit.window,
    source: limit.source,
    errorAt: limit.errorAt,
    message: limit.message,
    variant: limit.variant ?? null,
  };
}

/** The agent's transcript, read in the format of the file it resolves to (a harness switch keeps older files). */
export async function readAgentTranscriptLimit(agentId: string, workspace: string | null): Promise<TranscriptLimit | null> {
  const candidate = await resolveAgentTranscriptCandidate(agentId, workspace ?? '');
  const detection = candidate ? CANDIDATE_DETECTION[candidate.kind] : undefined;
  if (!candidate || !detection) return null;
  return toTranscriptLimit(await readUsageLimitFromTranscript(candidate.path, detection));
}

export async function readConversationTranscriptLimit(conv: LegacyConversation): Promise<TranscriptLimit | null> {
  const detection = usageLimitDetectionFor(conv.harness);
  if (detection === null || detection === 'kimi-pane') return null;
  const path = await resolveSessionFile(conv);
  return path ? toTranscriptLimit(await readUsageLimitFromTranscript(path, detection)) : null;
}

/** A transcript limit as a detection; a limit without a record timestamp has no identity and is not held. */
export function transcriptDetection(limit: TranscriptLimit | null): HoldDetection | null {
  if (!limit?.errorAt) return null;
  return { kind: 'transcript', key: limit.errorAt, limit };
}

const PROVIDER_NAMES: Record<PlanUsageProviderId, string> = { claude: 'Claude', codex: 'Codex' };
const MESSAGE_MAX = 300;

/**
 * The entry facts of a `transcript` or `pane-text` detection (WI-10 step 5).
 * The reset comes from the transcript's structured value, then the plan-usage
 * snapshot's exhausted window (`snapshotResetsAt`), then the message text.
 */
export function detectedEntryFacts(input: {
  readonly session: string;
  readonly detection: Exclude<HoldDetection, { kind: 'pane-menu' }>;
  readonly detectionKind: UsageLimitDetection;
  readonly harness: string | null;
  readonly model: string | null;
  readonly snapshotResetsAt: string | null;
  readonly sinceMs: number;
}): Pick<
  UsageLimitHoldEntry,
  | 'session' | 'window' | 'headline' | 'resetsAt' | 'resetsAtText' | 'resetSource'
  | 'detection' | 'harness' | 'provider' | 'message' | 'variant'
> {
  const { detection } = input;
  const provider = holdProvider(input.detectionKind, input.harness, input.model);
  const headline = provider ? `${PROVIDER_NAMES[provider]} usage limit reached` : 'Usage limit reached';
  const limit = detection.kind === 'transcript' ? detection.limit : null;
  const message = (detection.kind === 'transcript' ? detection.limit.message ?? null : detection.line)?.slice(0, MESSAGE_MAX) ?? null;
  const reset = resolveHoldResetAt({
    transcript: limit ? { resetsAt: limit.resetsAt, source: limit.source } : null,
    snapshotResetsAt: input.snapshotResetsAt,
    paneResetsText: null,
    firstSeenAtMs: input.sinceMs,
  });
  const kind: UsageLimitDetectionKind = detection.kind;
  return {
    session: input.session,
    window: usageLimitWindowOf(limit?.window ?? null, message ?? ''),
    headline,
    resetsAt: reset.resetsAt,
    resetsAtText: null,
    resetSource: reset.source,
    detection: kind,
    harness: input.harness,
    provider,
    message,
    variant: limit?.variant ?? null,
  };
}

/** The plan a held session bills against: Codex always the ChatGPT plan, else by model. */
export function holdProvider(detection: UsageLimitDetection, harness: string | null, model: string | null): PlanUsageProviderId | null {
  if (detection === 'codex') return 'codex';
  return planUsageProviderForModel(model, harness);
}

/** "Sat 4:00 PM" in the dashboard's local time. */
export function formatHoldClock(iso: string): string {
  return new Date(iso).toLocaleString('en-US', { weekday: 'short', hour: 'numeric', minute: '2-digit' });
}

const WINDOW_WORDS: Record<UsageLimitHoldEntry['window'], string> = { weekly: 'weekly ', session: '5-hour ', other: '' };

/** "PAN-1 work stopped on the Codex 5-hour usage limit; resets Sat 4:00 PM". */
export function holdNotificationMessage(entry: UsageLimitHoldEntry): string {
  // A pane-menu entry (no detection field) is always Claude Code's menu.
  const provider = entry.provider ?? (entry.detection === undefined ? 'claude' : null);
  const providerWord = provider ? `${PROVIDER_NAMES[provider]} ` : '';
  const reset = entry.resetsAt ? `resets ${formatHoldClock(entry.resetsAt)}` : 'reset time unknown';
  return `${entry.label} stopped on the ${providerWord}${WINDOW_WORDS[entry.window]}usage limit; ${reset}`;
}

export interface HoldNotifyDeps {
  readonly notify: () => boolean;
  readonly emitOnce: typeof emitActivityEntryOnce;
  readonly emitTts: typeof emitActivityTts;
}

const defaultNotifyDeps: HoldNotifyDeps = {
  notify: () => readPlanUsageConfig().notify,
  emitOnce: emitActivityEntryOnce,
  emitTts: emitActivityTts,
};

/**
 * WI-12: one durable activity entry per new hold (id
 * `usage-limit-hit:<session>:<limitKey>`), a desktop notification and a TTS
 * line when `usage.notify` is on. The id dedupes across restarts, so a hold
 * rebuilt after `pan reload` does not notify again.
 */
export async function notifyNewHold(
  entry: UsageLimitHoldEntry,
  limitKey: string,
  deps: HoldNotifyDeps = defaultNotifyDeps,
): Promise<void> {
  const notify = deps.notify();
  const link = entry.kind === 'conversation'
    ? `/conv/${encodeURIComponent(entry.id)}`
    : entry.issueId ? `/issues/${encodeURIComponent(entry.issueId)}` : undefined;
  const outcome = await deps.emitOnce({
    id: `usage-limit-hit:${entry.session}:${limitKey}`,
    source: 'dashboard',
    level: 'warn',
    audience: 'feed',
    message: holdNotificationMessage(entry),
    ...(entry.issueId ? { issueId: entry.issueId } : {}),
    ...(link ? { link } : {}),
    desktop: notify,
  });
  if (outcome === 'appended' && notify) {
    deps.emitTts({ utterance: `${entry.label} hit its usage limit`, priority: 1, source: 'dashboard', eventType: 'usage-limit.hit' });
  }
}
