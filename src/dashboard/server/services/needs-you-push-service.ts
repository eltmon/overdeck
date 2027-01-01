/**
 * PAN-2354: needs-you push — tell the operator's phone when an agent or
 * conversation asks a question, waits for approval, finishes or fails.
 *
 * Four sources feed one dispatcher (D-3):
 *   1. `agent.enrichment_changed` — agent questions (including `pan ask`
 *      decisions), plan approvals and permission prompts.
 *   2. The conversation pending-input feed, scanned every 5 s, but only while a
 *      push target exists (a Web Push subscription, a ready ntfy topic, or a
 *      phone with a push key while the directory is online).
 *   3. Instant wake: the AskUserQuestion hook heartbeat and
 *      `conversation.permission_changed` (waiting) call `wakeNeedsYouPush()`,
 *      which after a 500 ms debounce scans conversations and polls enrichment.
 *   4. Edge events: `agent.heartbeat_dead` and selected `pipeline.journal`
 *      entries (finished / failed).
 *
 * The scan also reads the open questions that Codex asked with its own tool (PAN-8359), each a subject of its own.
 *
 * So are the steps, questions and items of managed bots that wait for the operator (PAN-8200).
 *
 * A fifth is the list "To approve" (PAN-7881): `approval-gate-boot.ts` hands it over whenever it changes.
 *
 * Providers: Web Push, optional ntfy, and the Overdeck app (`native`, PAN-4843).
 *
 * PAN-6520 D-7(a): a question on a shared project's task that an active teammate
 * owns is routed to that teammate (`isQuestionRoutedToTeammate`), so its
 * question items are not observed here; plan and permission items still push.
 *
 * PAN-5111: every delivered push and every resolution of a pushed question or
 * approval goes to the push history (`~/.overdeck/logs/push-sent.jsonl`), read
 * back with its derived state by `getPushHistoryView()`. The conversation scan
 * also runs without a push target while a pushed conversation item is still
 * tracked, so its departure is recorded (it then pushes nothing new).
 *
 * Runs in the primary dashboard only; a peer would send every push twice.
 * Nothing here throws into the event-store subscriber.
 */
import type { ToApproveEntry } from '@overdeck/contracts';
import { getAgentState } from '../../../lib/agents/agent-state-read.js';
import { loadConfigSync } from '../../../lib/config-yaml.js';
import type { PushEventKind } from '../../../lib/config-yaml/push-config.js';
import { isNotificationsPaused } from '../../../lib/notifications/pause.js';
import { listLiveAgentQuestions } from '../../../lib/overdeck/agent-question-records.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { listWaitingManagedBotEffects } from '../../../lib/overdeck/managed-bot-effect-records.js';
import { listManagedBotItemsOfOperator, listStandingManagedBotItems } from '../../../lib/overdeck/managed-bot-item-records.js';
import { readRecordedAgentStopAt } from '../../../lib/overdeck/event-reads.js';
import {
  edgeNotificationFromEvent,
  pendingItemFromAgentQuestion,
  pendingItemFromManagedBot,
  pendingItemFromToApprove,
  pendingItemsFromConversationRow,
  pendingItemsFromEnrichment,
  type ConversationRowLike,
  type EdgeNotification,
  type EnrichmentPayloadLike,
} from '../../../lib/push/classify.js';
import { createNeedsYouDispatcher, type DispatcherStats, type NeedsYouDispatcher } from '../../../lib/push/dispatcher.js';
import { createNativePushProvider, nativePushPhones } from '../../../lib/push/native-provider.js';
import { createNtfyProvider } from '../../../lib/push/ntfy-provider.js';
import { operatorAnsweredBetween } from '../../../lib/push/operator-answers.js';
import {
  getPushHistory,
  PUSH_HISTORY_RECENT_LIMIT,
  pushEntryState,
  type PushEntryState,
  type PushHistory,
  type PushHistoryEntry,
  type PushStateContext,
} from '../../../lib/push/push-history.js';
import { listPushSubscriptions } from '../../../lib/push/subscription-store.js';
import type { ProviderSendOutcome, PushProvider } from '../../../lib/push/types.js';
import { createWebPushProvider } from '../../../lib/push/webpush-provider.js';
import { cachedIssueTitle } from './cached-issue-title.js';
import { isDeftToolId, isQuestionRoutedToTeammate } from './factory-queue.js';
import { getEventStore, type EventStore, type Unsubscribe } from '../event-store.js';
import { pollEnrichmentNow } from './agent-enrichment-service.js';
import { invalidateConversationsPendingInputShared } from './needs-you-feed.js';
import { currentDirectoryClient } from './directory-client.js';

export const CONVERSATION_SCAN_INTERVAL_MS = 5_000;
export const WAKE_DEBOUNCE_MS = 500;
/** PAN-5111 D-8: unresolved entries read as answered-or-withdrawn only after this long and one scan. */
export const WARM_AFTER_MS = 60_000;

export interface PushHistoryView extends PushHistoryEntry {
  state: PushEntryState;
}

export interface PushStatus {
  enabled: boolean;
  events: PushEventKind[];
  includePreview: boolean;
  webpush: {
    subscriptions: Array<{
      id: string;
      label: string;
      host: string;
      createdAt: string;
      lastSuccessAt: string | null;
      failureCount: number;
      thisDevice: boolean;
    }>;
  };
  ntfy: { state: 'off' | 'misconfigured' | 'ready'; reason?: string; host?: string; topicHint?: string };
  native: { phones: number; directoryOnline: boolean };
  stats: DispatcherStats;
}

interface ServiceState {
  dispatcher: NeedsYouDispatcher;
  readConversationFeed: () => Promise<{ body: unknown; status?: number }>;
  unsubscribe: Unsubscribe;
  scanTimer: ReturnType<typeof setInterval>;
  wakeTimer: ReturnType<typeof setTimeout> | null;
  scanInFlight: boolean;
  conversationSubjects: Set<string>;
  questionSubjects: Set<string>;
  history: PushHistory;
  now: () => number;
  startedAt: number;
  scanCompleted: boolean;
}

let state: ServiceState | null = null;

const readPushConfig = () => loadConfigSync().config.push;

export function defaultProviders(): PushProvider[] {
  return [createWebPushProvider(), createNtfyProvider(), createNativePushProvider({ directory: currentDirectoryClient })];
}

const EMPTY_STATS: DispatcherStats = { sent: 0, dropped: 0, rateLimited: 0, lastError: null, byProvider: {} };

/** PAN-8200: what bots need from the operator. Returns the questions among them, which lead to their item and notify nowhere else. */
function scanManagedBots(current: ServiceState, notify: boolean): ReadonlySet<string> {
  const questions = new Set<string>();
  try {
    const steps = listWaitingManagedBotEffects(current.now()).map(({ id, createdAt }) => pendingItemFromManagedBot({ id, what: 'step', sinceMs: Date.parse(createdAt) }));
    const asked = listStandingManagedBotItems().flatMap(({ id, state: is, decision, updatedAtMs }) => {
      if (is !== 'needs-you' || decision?.kind !== 'question') return [];
      questions.add(decision.id);
      return [pendingItemFromManagedBot({ id: decision.id, what: 'question', sinceMs: updatedAtMs }, id)];
    });
    const handed = listManagedBotItemsOfOperator().map(({ id, updatedAtMs }) => pendingItemFromManagedBot({ id, what: 'item', sinceMs: updatedAtMs }));
    current.dispatcher.observeSubject('managed-bots', [...steps, ...asked, ...handed], { notify });
  } catch (error) {
    console.warn('[push] scan of the bots failed:', error instanceof Error ? error.message : error);
  }
  return questions;
}

/**
 * PAN-8359: a question from Codex's own tool. One whose answer is on its way still counts, because the answer may
 * first start the conversation again: the note of the answer comes after that. An archived conversation shows no card.
 */
function scanCodexQuestions(current: ServiceState, notify: boolean, ofBots: ReadonlySet<string>): void {
  try {
    const seen = new Set<string>();
    for (const question of listLiveAgentQuestions()) {
      if (question.source !== 'codex' || question.status === 'sent' || ofBots.has(question.id)) continue;
      const conversation = question.askerKind === 'conversation' ? getConversationByName(question.askerId) : null;
      if (conversation?.archivedAt) continue;
      const item = pendingItemFromAgentQuestion(question, conversation?.title || question.askerId);
      seen.add(item.subject);
      current.dispatcher.observeSubject(item.subject, [item], { notify });
    }
    for (const subject of current.questionSubjects) {
      if (!seen.has(subject)) current.dispatcher.observeSubject(subject, [], { notify });
    }
    current.questionSubjects = seen;
  } catch (error) {
    console.warn('[push] question scan failed:', error instanceof Error ? error.message : error);
  }
}

async function scanConversations(): Promise<void> {
  const current = state;
  if (current === null || current.scanInFlight) return;
  current.scanInFlight = true;
  try {
    // Adoption (D-8) needs the history loaded before the first observation.
    await current.history.ready();
    // D-8a: keep observing departures of tracked items even without a target.
    const notify = await current.dispatcher.hasTargets();
    if (!notify && !current.dispatcher.tracksConversations()) return;
    scanCodexQuestions(current, notify, scanManagedBots(current, notify));
    const result = await current.readConversationFeed();
    if (result.status !== undefined || !Array.isArray(result.body)) return;
    const seen = new Set<string>();
    for (const row of result.body as ConversationRowLike[]) {
      if (!row || typeof row.name !== 'string') continue;
      const { subject, items } = pendingItemsFromConversationRow(row);
      seen.add(subject);
      current.dispatcher.observeSubject(subject, items, { notify });
    }
    // Answered items clear, so the next question in that conversation notifies.
    for (const subject of current.conversationSubjects) {
      if (!seen.has(subject)) current.dispatcher.observeSubject(subject, [], { notify });
    }
    current.conversationSubjects = seen;
    current.scanCompleted = true;
  } catch (error) {
    console.warn('[push] conversation scan failed:', error instanceof Error ? error.message : error);
  } finally {
    current.scanInFlight = false;
  }
}

/** Debounced (500 ms): scan conversations and poll enrichment now. */
export function wakeNeedsYouPush(_reason: string): void {
  const current = state;
  if (current === null || current.wakeTimer !== null) return;
  current.wakeTimer = setTimeout(() => {
    current.wakeTimer = null;
    // PAN-6440: the feed is shared with buildNeedsYou(); a wake must see the new state.
    invalidateConversationsPendingInputShared();
    void scanConversations();
    pollEnrichmentNow();
  }, WAKE_DEBOUNCE_MS);
}

/**
 * PAN-5074: true when `agentId` has a stop recorded before event `sequence`.
 * Only events older than the `agent.heartbeat_dead` count, because deacon-lite
 * appends its own `stopped` right after it; so a planning agent stopped by
 * finalize is suppressed and a genuine death still pushes. A failed read
 * pushes, as before.
 */
function stopRecordedBefore(agentId: string, sequence: number): boolean {
  try {
    return readRecordedAgentStopAt(getAgentState(agentId) ?? { id: agentId }, { beforeSequence: sequence }) !== null;
  } catch (error) {
    console.warn('[push] lifecycle read failed:', error instanceof Error ? error.message : error);
    return false;
  }
}

export function startNeedsYouPushService(deps: {
  readConversationFeed: () => Promise<{ body: unknown; status?: number }>;
  store?: Pick<EventStore, 'subscribe'>;
  providers?: PushProvider[];
  stopRecordedBefore?: (agentId: string, sequence: number) => boolean;
  history?: PushHistory;
  now?: () => number;
  /** PAN-6118: cached issue title for private push titles; defaults to the registered issue-cache resolver. */
  issueTitle?: (issueId: string) => string | null | undefined;
  /** PAN-6264: defaults to isNotificationsPaused. */
  isPaused?: () => boolean;
  /** PAN-6520 D-7(a): defaults to isQuestionRoutedToTeammate. */
  routedToTeammate?: (issueId: string) => boolean;
}): void {
  if (state !== null) return;
  const history = deps.history ?? getPushHistory();
  const now = deps.now ?? Date.now;
  const issueTitle = deps.issueTitle ?? cachedIssueTitle;
  const routedToTeammate = deps.routedToTeammate ?? ((id: string) => isQuestionRoutedToTeammate(id));
  void history.ready();
  const dispatcher = createNeedsYouDispatcher({
    providers: deps.providers ?? defaultProviders(),
    readConfig: readPushConfig,
    now,
    history,
    wasAnswered: operatorAnsweredBetween,
    isPaused: deps.isPaused ?? (() => isNotificationsPaused()),
  });
  const store = deps.store ?? getEventStore();

  const unsubscribe = store.subscribe((event) => {
    try {
      if (event.type === 'agent.enrichment_changed') {
        const { subject, items } = pendingItemsFromEnrichment(event.payload as EnrichmentPayloadLike, { issueTitle });
        // PAN-6520 D-7: a question on a task an active teammate owns is routed to them, not to the host's devices.
        // Deft escalations and menus are never routed (D-1, D-4), and the routing read runs only when a routable question exists.
        const routable = (item: (typeof items)[number]) => item.category === 'question' && !isDeftToolId(item.key.replace(/^auq:/, ''));
        const issueId = (event.payload as EnrichmentPayloadLike).issueId;
        const routed = items.some(routable) && typeof issueId === 'string' && issueId !== '' && routedToTeammate(issueId);
        dispatcher.observeSubject(subject, routed ? items.filter((item) => !routable(item)) : items);
      } else if (event.type === 'agent.heartbeat_dead' || event.type === 'pipeline.journal') {
        const isStopRecorded = deps.stopRecordedBefore ?? stopRecordedBefore;
        const edge = edgeNotificationFromEvent(event, {
          stopAlreadyRecorded: (agentId) => isStopRecorded(agentId, event.sequence),
          issueTitle,
        });
        if (edge) dispatcher.observeEdge(edge);
      } else if (event.type === 'conversation.permission_changed') {
        if ((event.payload as { waiting?: unknown }).waiting === true) wakeNeedsYouPush('permission');
      }
    } catch (error) {
      console.warn('[push] event handling failed:', error instanceof Error ? error.message : error);
    }
  });

  state = {
    dispatcher,
    readConversationFeed: deps.readConversationFeed,
    unsubscribe,
    scanTimer: setInterval(() => { void scanConversations(); }, CONVERSATION_SCAN_INTERVAL_MS),
    wakeTimer: null,
    scanInFlight: false,
    conversationSubjects: new Set(),
    questionSubjects: new Set(),
    history,
    now,
    startedAt: now(),
    scanCompleted: false,
  };
}

export function stopNeedsYouPushService(): void {
  const current = state;
  if (current === null) return;
  state = null;
  current.unsubscribe();
  clearInterval(current.scanTimer);
  if (current.wakeTimer !== null) clearTimeout(current.wakeTimer);
  current.dispatcher.dispose();
}

/** PAN-5093: send one edge notification through the running dispatcher; a no-op before start. */
export function pushNeedsYouEdge(notification: EdgeNotification): void {
  state?.dispatcher.observeEdge(notification);
}

/** PAN-7881: what waits in "To approve" now, all of it; a no-op before start. One that has left was decided. */
export function pushToApprove(entries: readonly ToApproveEntry[]): void {
  state?.dispatcher.observeSubject('to-approve', entries.map(pendingItemFromToApprove));
}

/** Send a test notification to every target, bypassing dedup and the rate limit. */
export function sendTestPush(): Promise<ProviderSendOutcome[]> {
  const dispatcher = state?.dispatcher ?? createNeedsYouDispatcher({
    providers: defaultProviders(),
    readConfig: readPushConfig,
    history: getPushHistory(),
  });
  return dispatcher.sendNow({
    kind: 'test',
    category: 'test',
    tag: 'test',
    title: 'Overdeck test notification',
    publicTitle: 'Overdeck test notification',
    body: 'Push works on this device.',
    url: '/m',
    issueId: null,
    ts: new Date().toISOString(),
  });
}

/** PAN-5111: the last `limit` pushes, newest first, each with its D-8 state. */
export async function getPushHistoryView(limit = PUSH_HISTORY_RECENT_LIMIT): Promise<PushHistoryView[]> {
  const current = state;
  const history = current?.history ?? getPushHistory();
  const ctx: PushStateContext = {
    trackedIds: current?.dispatcher.trackedIds() ?? new Set<string>(),
    isPending: (subject, key) => current?.dispatcher.isPending(subject, key) ?? false,
    warm: current !== null && current.scanCompleted && current.now() - current.startedAt >= WARM_AFTER_MS,
  };
  return (await history.recent(limit)).map((entry) => ({ ...entry, state: pushEntryState(entry, ctx) }));
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return 'invalid';
  }
}

/**
 * Status for the Settings panel. Never carries secret material (NFR-4): no
 * subscription keys or full endpoints, no ntfy token, and only a topic hint.
 */
export async function getNeedsYouPushStatus(callerDeviceId: string | null = null): Promise<PushStatus> {
  const cfg = readPushConfig();
  const records = await listPushSubscriptions();
  const ntfy: PushStatus['ntfy'] = cfg.ntfy.state === 'ready'
    ? { state: 'ready', host: hostOf(cfg.ntfy.url), topicHint: `${cfg.ntfy.topic.slice(0, 4)}…` }
    : cfg.ntfy.state === 'misconfigured'
      ? { state: 'misconfigured', reason: cfg.ntfy.reason }
      : { state: 'off' };
  return {
    enabled: cfg.enabled,
    events: [...cfg.events],
    includePreview: cfg.includePreview,
    webpush: {
      subscriptions: records.map(record => ({
        id: record.id,
        label: record.label,
        host: hostOf(record.endpoint),
        createdAt: record.createdAt,
        lastSuccessAt: record.lastSuccessAt,
        failureCount: record.failureCount,
        thisDevice: callerDeviceId !== null && record.credentialId === callerDeviceId,
      })),
    },
    ntfy,
    native: { phones: nativePushPhones().length, directoryOnline: currentDirectoryClient()?.isOnline() ?? false },
    stats: state?.dispatcher.stats() ?? EMPTY_STATS,
  };
}
