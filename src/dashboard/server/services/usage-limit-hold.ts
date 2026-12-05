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
 * PAN-6057: every harness with detection is scanned (`usage-limit-hold-sources.ts`);
 * a `transcript` or `pane-text` entry has no menu, so its resume just sends the message.
 *
 * The hold set lives in memory only; a dashboard restart rebuilds it from the
 * panes on the next scan. It runs in the primary dashboard only. Its shape (module
 * state, `deps` with production defaults, start, test reset) follows PAN-5091's
 * `backend-restart-recovery.ts`, whose Needs-you offer and Resume all this copies.
 */
import {
  exhaustedResetAt,
  type PlanUsageSnapshot,
  type UsageLimitHoldEntry,
  type UsageLimitHoldResult,
  type UsageLimitHoldRun,
  type UsageLimitHoldSnapshot,
} from '@overdeck/contracts';

import { getIssuePause } from '../../../lib/agents/agent-state.js';
import { messageAgent } from '../../../lib/agents/messaging.js';
import { isPeerDashboardProcess } from '../../../lib/boot-gates.js';
import { assessMemoryPressure, type MemoryPressureBand } from '../../../lib/cloister/memory-governor.js';
import { withConcurrencyLimit } from '../../../lib/concurrency.js';
import { handleConversationMessage } from '../../../lib/overdeck/conversation-message.js';
import { resolveSessionFile } from '../../../lib/overdeck/conversation-reads.js';
import { applyTriageUpdate } from '../../../lib/overdeck/conversation-triage-store.js';
import { readPlanUsageConfig } from '../../../lib/plan-usage/config.js';
import { headScheduledMessage, type ScheduledMessageStatus } from '../../../lib/overdeck/conversation-scheduled-messages.js';
import { usageLimitDetectionFor, type UsageLimitDetection } from '../../../lib/overdeck/conversation-usage-limit.js';
import type { LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { kimiUsageLimitFromPane } from '../../../lib/overdeck/kimi-pane-usage-limit.js';
import { isDeaconGloballyPaused } from '../../../lib/overdeck/control-settings.js';
import {
  decodeDoorResponse,
  deliverScheduledHeadNow,
  type ScheduledHeadNowResult,
} from '../../../lib/overdeck/scheduled-message-delivery.js';
import { answerSessionPaneChoice, paneChoiceFromText } from '../../../lib/session-pane-choice.js';
import { refusedBeforeTyping, resolveAgentPaneIo } from '../../../lib/terminal-backends/agent-pane-io.js';
import type { TerminalBackend } from '../../../lib/terminal-backends/types.js';
import {
  USAGE_LIMIT_RESUME_MESSAGE,
  holdResumeMode,
  isStaleHoldEntry,
  resolveHoldResetAt,
  isDueForAutoResume,
  stopAndWaitOptionIndex,
  usageLimitWindowOf,
} from '../../../lib/usage-limit-hold.js';
import { getPlanUsageSnapshot } from './plan-usage-service.js';
import {
  loadCancelledAutoContinues,
  saveCancelledAutoContinues,
  snoozeIfLimited,
  usageLimitHoldFixtureEntries,
} from './usage-limit-hold-store.js';
import {
  detectedEntryFacts,
  holdProvider,
  listLiveHoldAgents,
  listLiveHoldConversations,
  notifyNewHold,
  readAgentTranscriptLimit,
  readConversationTranscriptLimit,
  transcriptDetection,
  type HoldDetection,
  type LiveHoldAgent,
  type TranscriptLimit,
} from './usage-limit-hold-sources.js';

export type { LiveHoldAgent, TranscriptLimit } from './usage-limit-hold-sources.js';

/** How often the hold set is rebuilt from the panes. */
export const USAGE_LIMIT_HOLD_TICK_MS = 30_000;
/** Pane reads in flight at once (NFR-2). */
export const PANE_READ_CONCURRENCY = 4;
/** A `failed` entry is listed this long after its last attempt, then dropped. */
export const FAILED_ENTRY_TTL_MS = 60 * 60_000;
/** Screen lines read per pane: enough for the limit line above the menu. */
const PANE_READ_LINES = 90;
/** How long a resume run waits before it asks the resource governor again. */
export const PRESSURE_WAIT_MS = 15_000;
/** The wait after the menu answer, so the dialog has closed before anything is typed (H3). */
export const DIALOG_CLOSE_WAIT_MS = 2_000;
/** A continue message known not to have been typed is retried after this long. */
export const MESSAGE_RETRY_MS = 60_000;
/** Continue-message deliveries per entry before it is `failed`. */
export const MAX_MESSAGE_ATTEMPTS = 3;

/** The env switch that turns off automatic resumes only (D12). */
export const DISABLE_AUTO_RESUME_ENV = 'OVERDECK_DISABLE_USAGE_LIMIT_AUTO_RESUME';

export interface UsageLimitHoldDeps {
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Live agents of every detected harness; may throw, which skips the whole scan. */
  listLiveAgents: () => Promise<LiveHoldAgent[]>;
  /** Live conversations of every detected harness; may throw, which skips the whole scan. */
  listLiveConversations: () => Promise<LegacyConversation[]>;
  /** The session's screen; a throw means the pane could not be read. */
  readPane: (session: string, kind: 'agent' | 'conversation') => Promise<string>;
  readAgentTranscriptLimit: (agentId: string, workspace: string | null) => Promise<TranscriptLimit | null>;
  readConversationTranscriptLimit: (conv: LegacyConversation) => Promise<TranscriptLimit | null>;
  /** PAN-6057: the plan-usage snapshot, for the reset of an exhausted window. */
  readSnapshot: () => PlanUsageSnapshot | null;
  /** PAN-6057: `usage.auto_continue` and `usage.snooze_limited`. */
  autoContinueConversations: () => boolean;
  snoozeLimited: () => boolean;
  snoozeConversation: (name: string, untilIso: string) => void;
  notifyNewHold: (entry: UsageLimitHoldEntry, limitKey: string) => Promise<void>; // WI-12
  loadCancelled: () => Promise<Map<string, number>>;
  saveCancelled: (cancelled: ReadonlyMap<string, number>, nowMs: number) => Promise<void>;
  isFrozen: () => boolean;
  pressureBand: () => Promise<MemoryPressureBand>;
  issuePaused: (issueId: string) => boolean;
  /** Answer the session's menu by index, signature-checked; `delivery-unconfirmed` is not ok. */
  answerChoice: (session: string, answer: { selectedIndex: number; signature: string }) => Promise<{ ok: boolean; error?: string }>;
  scheduledHeadStatus: (name: string) => ScheduledMessageStatus | null;
  sendScheduledNow: (name: string) => Promise<ScheduledHeadNowResult>;
  deliverToAgent: (agentId: string, text: string) => Promise<DeliveryResult>;
  deliverToConversation: (name: string, text: string) => Promise<DeliveryResult>;
}

/** A continue-message delivery: `knownNotDelivered` only when no text can have been typed (D6). */
export interface DeliveryResult {
  readonly ok: boolean;
  readonly knownNotDelivered: boolean;
  readonly error?: string;
}

/** One held session and the facts the service keeps beside the contract entry. */
interface HoldRecord {
  readonly entry: UsageLimitHoldEntry;
  /** The detection's identity (D-6): menu headline, limit record timestamp, or pane line. */
  readonly limitKey: string;
  /** Who the session is, for the resume mode recomputed on every scan (WI-11). */
  readonly modeSubject: ModeSubject;
  /** When the last resume attempt for this entry ended (the `failed` TTL counts from it). */
  readonly lastAttemptAtMs: number | null;
  /** Continue-message deliveries made so far (D6). */
  readonly attempts: number;
  /** When a `message-owed` entry may be retried. */
  readonly nextAttemptAtMs: number | null;
}

type ModeSubject = Parameters<typeof holdResumeMode>[0];

interface MutableRun {
  trigger: UsageLimitHoldRun['trigger'];
  state: UsageLimitHoldRun['state'];
  startedAt: string;
  finishedAt: string | null;
  current: string | null;
  waitingForPressure: boolean;
  total: number;
  results: UsageLimitHoldResult[];
  cancelled: boolean;
}

/** A live session the scan reads. */
interface ScanSubject {
  readonly session: string;
  readonly kind: 'agent' | 'conversation';
  readonly detection: UsageLimitDetection;
  readonly harness: string | null;
  readonly model: string | null;
  readonly agent?: LiveHoldAgent;
  readonly conversation?: LegacyConversation;
}

/**
 * The session's screen through the host's terminal backend. Agents and
 * conversations both keep the legacy tmux fallback: membership already needs a
 * live session, and a legacy tmux conversation on a Herdr host counts as live.
 */
export async function readHoldPane(session: string, backend?: TerminalBackend): Promise<string> {
  return (await resolveAgentPaneIo(session, backend)).read(PANE_READ_LINES);
}

const defaultDeps: UsageLimitHoldDeps = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  listLiveAgents: listLiveHoldAgents,
  listLiveConversations: listLiveHoldConversations,
  readPane: (session) => readHoldPane(session),
  readAgentTranscriptLimit,
  readConversationTranscriptLimit,
  readSnapshot: getPlanUsageSnapshot,
  autoContinueConversations: () => readPlanUsageConfig().autoContinue,
  snoozeLimited: () => readPlanUsageConfig().snoozeLimited,
  snoozeConversation: (name, untilIso) => void applyTriageUpdate({ name, snoozedUntil: untilIso }),
  notifyNewHold: (entry, limitKey) => notifyNewHold(entry, limitKey),
  loadCancelled: loadCancelledAutoContinues,
  saveCancelled: saveCancelledAutoContinues,
  isFrozen: isDeaconGloballyPaused,
  pressureBand: async () => (await assessMemoryPressure()).band,
  issuePaused: (issueId) => getIssuePause(issueId).status !== 'unpaused',
  answerChoice: async (session, answer) => {
    const { body, status } = await answerSessionPaneChoice(session, answer);
    if (body.ok === true) return { ok: true };
    return { ok: false, error: typeof body.error === 'string' ? body.error : `status ${status ?? 'unknown'}` };
  },
  scheduledHeadStatus: (name) => headScheduledMessage(name)?.status ?? null,
  sendScheduledNow: (name) => deliverScheduledHeadNow(name),
  deliverToAgent: async (agentId, text) => {
    try {
      const outcome = await messageAgent(agentId, text, 'usage-limit-resume');
      return {
        ok: outcome.delivered,
        knownNotDelivered: !outcome.delivered && refusedBeforeTyping(outcome.reason),
        ...(outcome.reason ? { error: outcome.reason } : {}),
      };
    } catch (error) {
      return { ok: false, knownNotDelivered: false, error: errorText(error) };
    }
  },
  deliverToConversation: async (name, text) => {
    try {
      const { status, body } = decodeDoorResponse(
        await handleConversationMessage(name, { message: text }, { resolveSessionFile, generateAiTitle: async () => {} }),
      );
      if (status >= 200 && status < 300) return { ok: true, knownNotDelivered: false };
      const record = body as { error?: unknown; deliveryUnknown?: unknown } | null;
      return {
        ok: false,
        knownNotDelivered: status === 409 || record?.deliveryUnknown === false,
        error: typeof record?.error === 'string' ? record.error : `status ${status}`,
      };
    } catch (error) {
      return { ok: false, knownNotDelivered: false, error: errorText(error) };
    }
  },
};

let deps: UsageLimitHoldDeps = defaultDeps;
/** The hold set, keyed by terminal session. A state change replaces the record. */
const holds = new Map<string, HoldRecord>();
let started = false;
let timer: ReturnType<typeof setInterval> | null = null;
let ticking = false;
let run: MutableRun | null = null;
let runDone: Promise<void> = Promise.resolve();
/** The reset instant of each session's last automatic attempt (D4: one per reset). */
const lastAutoAttempt = new Map<string, string | null>();
/** D-6: the limit key each session was last resumed from; the same failed turn is not held again. */
const resumedKeys = new Map<string, string>();
/** WI-11: cancelled auto-continues (`<session>:<limitKey>`, loaded on the first scan) and automatic resume times. */
let cancelled: Map<string, number> | null = null;
const autoResumeTimes = new Map<string, number[]>();
const DAY_MS = 24 * 60 * 60_000;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function subjectsOf(agents: readonly LiveHoldAgent[], conversations: readonly LegacyConversation[]): ScanSubject[] {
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

/** The subject's transcript limit; a throw means the transcript could not be read. */
async function readSubjectTranscript(subject: ScanSubject): Promise<TranscriptLimit | null> {
  if (subject.agent) return deps.readAgentTranscriptLimit(subject.agent.id, subject.agent.workspace);
  return subject.conversation ? deps.readConversationTranscriptLimit(subject.conversation) : null;
}

/**
 * Find one session's usage limit (WI-10 step 2): Claude Code's menu on the
 * pane, else its transcript; Codex and ACP from the transcript only; Kimi
 * Code from the pane text. `unreadable` keeps what is there and creates nothing.
 */
async function detectSubject(subject: ScanSubject): Promise<HoldDetection | null | 'unreadable'> {
  try {
    if (subject.detection === 'codex' || subject.detection === 'acp') {
      return transcriptDetection(await readSubjectTranscript(subject));
    }
    const screen = await deps.readPane(subject.session, subject.kind);
    if (subject.detection === 'kimi-pane') {
      const found = kimiUsageLimitFromPane(screen);
      return found ? { kind: 'pane-text', key: found.key, line: found.headline } : null;
    }
    const menu = paneChoiceFromText(screen)?.usageLimit;
    if (menu) return { kind: 'pane-menu', key: menu.headline, headline: menu.headline, resetsAtText: menu.resetsAt };
    return transcriptDetection(await readSubjectTranscript(subject));
  } catch {
    return 'unreadable';
  }
}

/** The pane-menu path's transcript read: a failure only loses the structured reset. */
async function readTranscriptLimit(subject: ScanSubject): Promise<TranscriptLimit | null> {
  try {
    return await readSubjectTranscript(subject);
  } catch (error) {
    console.warn(`[usage-limit-hold] transcript read failed for ${subject.session}: ${errorText(error)}`);
  }
  return null;
}

/** The plan-usage snapshot's reset for the subject's exhausted provider, or null. */
function snapshotResetsAt(subject: ScanSubject, nowMs: number): string | null {
  const provider = holdProvider(subject.detection, subject.harness, subject.model);
  if (!provider) return null;
  try {
    return exhaustedResetAt(deps.readSnapshot(), provider, nowMs, subject.model);
  } catch {
    return null;
  }
}

/** The entry facts of a session first seen at Claude Code's menu (FR-2); the PAN-5856 shape, unchanged. */
async function paneMenuFacts(subject: ScanSubject, menu: { headline: string; resetsAtText: string | null }, sinceMs: number) {
  const transcript = await readTranscriptLimit(subject);
  const reset = resolveHoldResetAt({
    transcript,
    snapshotResetsAt: snapshotResetsAt(subject, sinceMs),
    paneResetsText: menu.resetsAtText,
    firstSeenAtMs: sinceMs,
  });
  return {
    session: subject.session,
    window: usageLimitWindowOf(transcript?.window ?? null, menu.headline),
    headline: menu.headline,
    resetsAt: reset.resetsAt,
    resetsAtText: menu.resetsAtText,
    resetSource: reset.source,
  };
}

function modeSubjectOf(subject: ScanSubject): ModeSubject {
  const conv = subject.conversation;
  return conv ? { kind: 'conversation', tmuxSession: conv.tmuxSession, laneKey: conv.laneKey ?? null } : { kind: 'agent' };
}

const cancelKey = (record: HoldRecord): string => `${record.entry.session}:${record.limitKey}`;

/** WI-11: the entry's resume mode and cancel flag now; replaces the record only when they changed. */
function refreshResumeMode(record: HoldRecord, nowMs: number): void {
  const isCancelled = cancelled?.has(cancelKey(record)) ?? false;
  const guarded = record.entry.detection !== undefined && record.entry.detection !== 'pane-menu';
  const recent = (autoResumeTimes.get(record.entry.session) ?? []).filter((at) => nowMs - at < DAY_MS);
  const resumeMode = holdResumeMode(record.modeSubject, {
    autoContinueConversations: deps.autoContinueConversations(),
    cancelled: isCancelled,
    stale: guarded && isStaleHoldEntry(record.entry),
    autoResumesInLast24h: guarded ? recent.length : 0,
  });
  const autoContinueCancelled = isCancelled ? true : undefined;
  if (resumeMode === record.entry.resumeMode && autoContinueCancelled === record.entry.autoContinueCancelled) return;
  updateRecord(record, { entry: { resumeMode, autoContinueCancelled } });
}

/** A new entry for a session first seen on a usage limit (FR-2, WI-10 step 5). */
async function newEntry(subject: ScanSubject, detected: HoldDetection): Promise<UsageLimitHoldEntry> {
  const sinceMs = deps.now();
  const facts = detected.kind === 'pane-menu'
    ? await paneMenuFacts(subject, detected, sinceMs)
    : detectedEntryFacts({
        session: subject.session,
        detection: detected,
        detectionKind: subject.detection,
        harness: subject.harness,
        model: subject.model,
        snapshotResetsAt: snapshotResetsAt(subject, sinceMs),
        sinceMs,
      });
  const shared = { ...facts, since: new Date(sinceMs).toISOString(), state: 'blocked' as const, lastError: null };
  if (subject.agent) {
    const { id, issueId, role } = subject.agent;
    return {
      ...shared,
      id,
      kind: 'agent',
      label: [issueId ?? id, role].filter(Boolean).join(' '),
      issueId,
      role,
      resumeMode: holdResumeMode(modeSubjectOf(subject)),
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
    resumeMode: holdResumeMode(modeSubjectOf(subject)),
  };
}

/**
 * Rebuild the hold set from the live sessions (FR-1, PAN-6057 FR-3). A record
 * that changed while the sessions were read (a resume run moved it) is left
 * alone: the read is older than the change.
 */
export async function scanUsageLimitHolds(): Promise<void> {
  let subjects: ScanSubject[];
  try {
    subjects = subjectsOf(await deps.listLiveAgents(), await deps.listLiveConversations());
  } catch (error) {
    console.warn(`[usage-limit-hold] live session list failed; scan skipped: ${errorText(error)}`);
    return;
  }
  cancelled ??= await deps.loadCancelled().catch(() => new Map<string, number>());
  const seen = new Map(holds);
  const reads = await withConcurrencyLimit(
    subjects.map((subject) => async () => ({ subject, detected: await detectSubject(subject) })),
    PANE_READ_CONCURRENCY,
  );

  const live = new Set(subjects.map((subject) => subject.session));
  for (const [session, record] of seen) {
    if (!live.has(session) && record.entry.state === 'blocked' && holds.get(session) === record) holds.delete(session);
  }
  for (const session of resumedKeys.keys()) if (!live.has(session)) resumedKeys.delete(session);

  const created: Array<Promise<void>> = [];
  for (const { subject, detected } of reads) {
    if (detected === 'unreadable') continue; // Keep what is there, create nothing.
    const before = seen.get(subject.session);
    if (holds.get(subject.session) !== before) continue;
    if (before?.entry.state === 'answering') continue;
    if (!detected) {
      // A transcript or pane-text entry still owed its message is dropped too: the limit is gone,
      // so the session moved on (e.g. the operator's own message), and a late continue would land mid-work.
      if (before?.entry.state === 'blocked' || (before?.entry.state === 'message-owed' && before.entry.detection)) holds.delete(subject.session);
      continue;
    }
    // The same key is the same limit event: keep the entry, its reset and its
    // delivery history. A different key is a new limit event and a new entry.
    if (before && before.limitKey === detected.key) continue;
    // D-6: the failed turn this session was resumed from, until the new turn starts.
    if (detected.kind !== 'pane-menu' && resumedKeys.get(subject.session) === detected.key) continue;
    // A menu the hold answered leaves its limit record at the transcript tail
    // until the continue message lands: that is the same event, not a new one.
    if (before && before.entry.state !== 'blocked' && !before.entry.detection && detected.kind === 'transcript') continue;
    created.push(
      newEntry(subject, detected).then((entry) => {
        if (holds.get(subject.session) !== before) return;
        holds.set(subject.session, newRecord(entry, detected.key, modeSubjectOf(subject)));
        snoozeIfLimited(entry, deps);
        void deps.notifyNewHold(entry, detected.key).catch(() => undefined);
      }),
    );
  }
  await Promise.all(created);

  const nowMs = deps.now();
  for (const record of [...holds.values()]) refreshResumeMode(record, nowMs);
  for (const [session, record] of holds) {
    if (record.entry.state !== 'failed') continue;
    const sinceMs = record.lastAttemptAtMs ?? Date.parse(record.entry.since);
    if (nowMs - sinceMs > FAILED_ENTRY_TTL_MS) holds.delete(session);
  }
}

function newRecord(entry: UsageLimitHoldEntry, limitKey: string, modeSubject: ModeSubject): HoldRecord {
  return { entry, limitKey, modeSubject, lastAttemptAtMs: null, attempts: 0, nextAttemptAtMs: null };
}

function findRecord(id: string): HoldRecord | undefined {
  return [...holds.values()].find((record) => record.entry.id === id);
}

/** Replace a record with a changed copy; a scan that read the panes before the change then leaves it alone. */
function updateRecord(record: HoldRecord, change: Partial<Omit<HoldRecord, 'entry'>> & { entry?: Partial<UsageLimitHoldEntry> }): HoldRecord {
  const next: HoldRecord = { ...record, ...change, entry: { ...record.entry, ...change.entry } };
  holds.set(record.entry.session, next);
  return next;
}

function removeRecord(record: HoldRecord): void {
  if (holds.get(record.entry.session) === record) holds.delete(record.entry.session);
}

/** Remove a record whose session was resumed, and remember its key so the scan does not hold it again (D-6). */
function removeResumed(record: HoldRecord): void {
  removeRecord(record);
  resumedKeys.set(record.entry.session, record.limitKey);
}

function result(id: string, outcome: UsageLimitHoldResult['outcome'], reason?: string): UsageLimitHoldResult {
  return reason ? { id, outcome, reason } : { id, outcome };
}

/** Send the continue message to a session whose menu is answered (D6, D8). */
async function deliverContinueMessage(record: HoldRecord): Promise<UsageLimitHoldResult> {
  const { entry } = record;
  const delivered = entry.kind === 'agent'
    ? await deps.deliverToAgent(entry.id, USAGE_LIMIT_RESUME_MESSAGE)
    : await deps.deliverToConversation(entry.id, USAGE_LIMIT_RESUME_MESSAGE);
  const nowMs = deps.now();
  if (delivered.ok) {
    removeResumed(record);
    return result(entry.id, 'resumed');
  }
  const reason = delivered.error ?? 'delivery failed';
  if (delivered.knownNotDelivered) {
    const attempts = record.attempts + 1;
    if (attempts >= MAX_MESSAGE_ATTEMPTS) {
      const lastError = `continue message not delivered after ${attempts} attempts: ${reason}`;
      updateRecord(record, { attempts, nextAttemptAtMs: null, lastAttemptAtMs: nowMs, entry: { state: 'failed', lastError } });
      return result(entry.id, 'failed', lastError);
    }
    updateRecord(record, {
      attempts,
      nextAttemptAtMs: nowMs + MESSAGE_RETRY_MS,
      lastAttemptAtMs: nowMs,
      entry: { state: 'message-owed', lastError: reason },
    });
    return result(entry.id, 'message-owed', reason);
  }
  const lastError = `may have been delivered; not re-sent: ${reason}`;
  updateRecord(record, { attempts: record.attempts + 1, nextAttemptAtMs: null, lastAttemptAtMs: nowMs, entry: { state: 'failed', lastError } });
  return result(entry.id, 'failed', lastError);
}

/** D7: a conversation with a queued scheduled message gets that message, never the continue message. */
async function resumeWithScheduledMessage(
  record: HoldRecord,
  trigger: UsageLimitHoldRun['trigger'],
): Promise<UsageLimitHoldResult> {
  const { entry } = record;
  if (trigger === 'reset-time') {
    // The stated reset has passed, so the scheduled-message tick sends it.
    removeResumed(record);
    return result(entry.id, 'menu-only', 'the queued scheduled message is sent by its own tick');
  }
  const sent = await deps.sendScheduledNow(entry.id).catch(() => 'unknown' as const);
  if (sent === 'sent') {
    removeResumed(record);
    return result(entry.id, 'resumed', 'sent the queued scheduled message');
  }
  if (sent === 'not-claimed') {
    removeResumed(record);
    return result(entry.id, 'menu-only', 'the scheduled-message tick owns the queued message');
  }
  const lastError = `queued scheduled message not sent (${sent})`;
  updateRecord(record, { nextAttemptAtMs: null, lastAttemptAtMs: deps.now(), entry: { state: 'failed', lastError } });
  return result(entry.id, 'failed', lastError);
}

/**
 * Resume one held session (FR-7): select "Stop and wait for limit to reset" by
 * label, then send the continue message (or the queued scheduled message). The
 * entry is looked up when the run reaches it (H9). The credits option is never
 * selected, and a message that may have been typed is never sent again.
 */
async function resumeEntry(id: string, trigger: UsageLimitHoldRun['trigger']): Promise<UsageLimitHoldResult> {
  let record = findRecord(id);
  if (!record) return result(id, 'already-clear');
  const { entry } = record;
  if (trigger === 'reset-time' && entry.kind === 'agent' && entry.issueId && deps.issuePaused(entry.issueId)) {
    return result(id, 'skipped', 'issue paused');
  }
  if (entry.state === 'failed') return result(id, 'skipped', entry.lastError ?? 'not re-sent');
  if (entry.state === 'answering') return result(id, 'skipped', 'already being answered');
  if (entry.state === 'message-owed') return deliverContinueMessage(record);
  // PAN-6057: a transcript or pane-text entry has no menu to answer.
  if (entry.detection && entry.detection !== 'pane-menu') {
    record = updateRecord(record, { attempts: 0, nextAttemptAtMs: null, entry: { state: 'message-owed', lastError: null } });
    return deliverOwedMessage(record, trigger);
  }

  let screen: string;
  try {
    screen = await deps.readPane(entry.session, entry.kind);
  } catch (error) {
    return result(id, 'failed', `pane unreadable: ${errorText(error)}`);
  }
  if (findRecord(id) !== record) return result(id, 'skipped', 'the entry changed while its pane was read');
  const choice = paneChoiceFromText(screen);
  if (!choice?.usageLimit) {
    removeRecord(record);
    return result(id, 'already-clear');
  }
  const selectedIndex = stopAndWaitOptionIndex(choice.options);
  if (selectedIndex === null) {
    const lastError = 'no "Stop and wait for limit to reset" option';
    updateRecord(record, { lastAttemptAtMs: deps.now(), entry: { lastError } });
    return result(id, 'failed', lastError);
  }

  record = updateRecord(record, { entry: { state: 'answering' } });
  const answer = await deps.answerChoice(entry.session, { selectedIndex, signature: choice.signature })
    .catch((error: unknown) => ({ ok: false, error: errorText(error) }));
  if (!answer.ok) {
    const lastError = answer.error ?? 'the menu answer failed';
    updateRecord(record, { lastAttemptAtMs: deps.now(), entry: { state: 'blocked', lastError } });
    return result(id, 'failed', lastError);
  }
  record = updateRecord(record, { attempts: 0, nextAttemptAtMs: null, entry: { state: 'message-owed', lastError: null } });

  // Let the dialog close before anything is typed into the session (H3).
  await deps.sleep(DIALOG_CLOSE_WAIT_MS);
  if (findRecord(id) !== record) return result(id, 'skipped', 'a new usage limit replaced the entry');
  return deliverOwedMessage(record, trigger);
}

/** D7: a conversation's queued scheduled message goes first; otherwise the continue message. */
function deliverOwedMessage(record: HoldRecord, trigger: UsageLimitHoldRun['trigger']): Promise<UsageLimitHoldResult> {
  if (record.entry.kind === 'conversation') {
    const head = deps.scheduledHeadStatus(record.entry.id);
    if (head === 'pending' || head === 'sending') return resumeWithScheduledMessage(record, trigger);
  }
  return deliverContinueMessage(record);
}

/** Wait while the resource governor is not admitting, or cannot answer; Stop ends the wait. */
async function waitForPressure(active: MutableRun): Promise<void> {
  while (!active.cancelled) {
    let band: MemoryPressureBand | 'unknown';
    try {
      band = await deps.pressureBand();
    } catch (error) {
      console.warn(`[usage-limit-hold] governor check failed, waiting: ${errorText(error)}`);
      band = 'unknown';
    }
    if (band === 'ok') break;
    active.waitingForPressure = true;
    await deps.sleep(PRESSURE_WAIT_MS);
  }
  active.waitingForPressure = false;
}

async function runResume(active: MutableRun, ids: readonly string[]): Promise<void> {
  try {
    for (const id of ids) {
      await waitForPressure(active);
      if (active.cancelled) break;
      active.current = id;
      const record = findRecord(id);
      if (active.trigger === 'reset-time' && record) lastAutoAttempt.set(record.entry.session, record.entry.resetsAt);
      let outcome: UsageLimitHoldResult;
      try {
        outcome = await resumeEntry(id, active.trigger);
      } catch (error) {
        outcome = result(id, 'failed', errorText(error));
      }
      active.results.push(outcome);
      if (active.trigger === 'reset-time' && outcome.outcome === 'resumed' && record) {
        const nowMs = deps.now();
        const times = (autoResumeTimes.get(record.entry.session) ?? []).filter((at) => nowMs - at < DAY_MS);
        autoResumeTimes.set(record.entry.session, [...times, nowMs]);
      }
      active.current = null;
    }
  } finally {
    active.current = null;
    active.waitingForPressure = false;
    active.state = 'done';
    active.finishedAt = new Date(deps.now()).toISOString();
    const resumed = active.results.filter((entry) => entry.outcome === 'resumed').length;
    console.log(`[usage-limit-hold] resume run (${active.trigger}) ${active.cancelled ? 'stopped' : 'finished'}: ${resumed} of ${ids.length} resumed`);
  }
}

export type UsageLimitResumeStart =
  | { started: true; count: number }
  | { started: false; reason: 'running' | 'nothing-to-resume' };

/**
 * Start a resume run in the background, one entry at a time in `since` order
 * behind the pressure wait (FR-5, FR-6). `operator` takes every entry that can
 * be resumed; `reset-time` takes the ids it is given. A `failed` entry is never
 * taken: its message may have been delivered (D6).
 */
export function startUsageLimitResumeAll(
  trigger: UsageLimitHoldRun['trigger'],
  ids?: readonly string[],
): UsageLimitResumeStart {
  if (run?.state === 'running') return { started: false, reason: 'running' };
  // `operator` without ids takes every entry; `reset-time` and one-entry resumes take the ids given.
  const wanted = trigger === 'operator' && ids === undefined ? null : new Set(ids ?? []);
  const selected = getUsageLimitHoldSnapshot().entries
    .filter((entry) => entry.state === 'blocked' || entry.state === 'message-owed')
    .filter((entry) => wanted === null || wanted.has(entry.id))
    .map((entry) => entry.id);
  if (selected.length === 0) return { started: false, reason: 'nothing-to-resume' };
  const active: MutableRun = {
    trigger,
    state: 'running',
    startedAt: new Date(deps.now()).toISOString(),
    finishedAt: null,
    current: null,
    waitingForPressure: false,
    total: selected.length,
    results: [],
    cancelled: false,
  };
  run = active;
  runDone = runResume(active, selected).catch(() => undefined);
  return { started: true, count: selected.length };
}

/** Stop a running resume run before its next entry. False when none runs (FR-10). */
export function stopUsageLimitResumeAll(): boolean {
  if (run?.state !== 'running') return false;
  run.cancelled = true;
  return true;
}

function runSnapshot(): UsageLimitHoldRun | null {
  if (!run) return null;
  return {
    trigger: run.trigger,
    state: run.state,
    startedAt: run.startedAt,
    finishedAt: run.finishedAt,
    current: run.current,
    waitingForPressure: run.waitingForPressure,
    total: run.total,
    results: [...run.results],
  };
}

function autoResumeEnabled(): boolean {
  return process.env[DISABLE_AUTO_RESUME_ENV] !== '1' && !deps.isFrozen();
}

/** The hold set for `GET /api/usage-limit-hold` (FR-3); the UAT fixture's entries in fixture mode. */
export function getUsageLimitHoldSnapshot(): UsageLimitHoldSnapshot {
  const fixture = usageLimitHoldFixtureEntries();
  if (fixture) return { entries: fixture, run: null, autoResumeEnabled: autoResumeEnabled() };
  const entries = [...holds.values()]
    .map((record) => record.entry)
    .sort((a, b) => a.since.localeCompare(b.since) || a.id.localeCompare(b.id));
  return { entries, run: runSnapshot(), autoResumeEnabled: autoResumeEnabled() };
}

/**
 * WI-11: turn one entry's auto-continue off (or back on); the choice outlives
 * a dashboard restart. False for an unknown id. Fixture mode answers without acting.
 */
export function setHoldAutoContinue(id: string, enabled: boolean): boolean {
  const fixture = usageLimitHoldFixtureEntries();
  if (fixture) return fixture.some((entry) => entry.id === id);
  const record = findRecord(id);
  if (!record) return false;
  const nowMs = deps.now();
  cancelled ??= new Map();
  if (enabled) cancelled.delete(cancelKey(record));
  else cancelled.set(cancelKey(record), nowMs);
  void deps.saveCancelled(cancelled, nowMs).catch((error: unknown) => console.warn(`[usage-limit-hold] cancel not saved: ${errorText(error)}`));
  refreshResumeMode(record, nowMs);
  return true;
}

/** WI-11: resume one entry now, as the operator. Fixture mode answers without acting. */
export function resumeHoldEntryNow(id: string): UsageLimitResumeStart | { started: false; reason: 'unknown' } {
  const fixture = usageLimitHoldFixtureEntries();
  if (fixture) return fixture.some((entry) => entry.id === id) ? { started: true, count: 1 } : { started: false, reason: 'unknown' };
  if (!findRecord(id)) return { started: false, reason: 'unknown' };
  return startUsageLimitResumeAll('operator', [id]);
}

/**
 * The tick's automatic step (FR-6, D4): when no run runs, the Deacon is not
 * frozen and the env switch is off, start a reset-time run with the `auto`
 * entries whose reset passed a minute ago and were not tried for that reset,
 * plus the `message-owed` entries whose retry time has come. An `operator`
 * entry at the menu is never collected (FR-8).
 */
export function startDueAutoResumes(): UsageLimitResumeStart | null {
  if (run?.state === 'running' || !autoResumeEnabled()) return null;
  const nowMs = deps.now();
  const due = [...holds.values()]
    .filter(({ entry, nextAttemptAtMs }) => (entry.state === 'blocked'
      ? isDueForAutoResume(entry, nowMs, lastAutoAttempt.get(entry.session))
      : entry.state === 'message-owed' && nextAttemptAtMs !== null && nextAttemptAtMs <= nowMs))
    .map(({ entry }) => entry.id);
  return due.length > 0 ? startUsageLimitResumeAll('reset-time', due) : null;
}

async function tick(): Promise<void> {
  if (ticking) return;
  ticking = true;
  try {
    await scanUsageLimitHolds();
    startDueAutoResumes();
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
  if (run?.state === 'running') run.cancelled = true;
  run = null;
  runDone = Promise.resolve();
  holds.clear();
  lastAutoAttempt.clear();
  resumedKeys.clear();
  autoResumeTimes.clear();
  cancelled = null;
  deps = { ...defaultDeps, ...overrides };
}

/** Test seam: resolves when the latest resume run has finished. */
export function _usageLimitResumeRunDoneForTests(): Promise<void> {
  return runDone;
}
