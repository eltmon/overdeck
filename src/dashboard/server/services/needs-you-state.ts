/**
 * needs-you-state (PAN-7177) — one answer for the feeds behind "Needs
 * you" and for "To approve", and one event when any of them changes.
 *
 * Each open tab used to poll nine routes every 5 s. Now, while at least one
 * domain-event subscriber is connected (`retainNeedsYouWatch`), the server
 * checks every source every 5 s, once for all tabs, and at once after a
 * hook that parks a conversation (`wakeNeedsYouWatch`). When a source's answer
 * differs, `needs_you.changed` goes out (`emitOnly`: derived runtime state,
 * never stored), and the page reads `GET /api/needs-you/feeds?revision=N`.
 * The one list is built from these feeds and more in `needs-you-list.ts` (PAN-7283).
 * `toApprove` (PAN-7881) is a list of its own: `needs-you-list.ts` never reads it, and only a person may (`mayReadFeed`).
 * `watched-reads.ts` holds the rules for the check, the read and a failing source.
 */
import { listProjectsSync } from '../../../lib/projects.js';
import { getEventStore } from '../event-store.js';
import { hasIssueStateGap, type IssueStateGaps, issueStateGaps, NO_ISSUE_STATE_GAPS } from './issue-states-known.js';
import { createWatchedReads, type WatchedAnswers } from './watched-reads.js';

export const NEEDS_YOU_FEEDS = [
  'pendingInput', 'agentRequests', 'questions', 'mcpSignIns', 'connectorRequests', 'connectorNotices',
  'chatPlaces', 'budgetHolds', 'usageLimitHold', 'connectionBreaks', 'backendRestart', 'fleet', 'toApprove',
] as const;
export type NeedsYouFeedName = (typeof NEEDS_YOU_FEEDS)[number];

/** Each source answers with the body of its own route. */
export type NeedsYouSources = Record<NeedsYouFeedName, () => unknown>;

export interface NeedsYouFeeds extends WatchedAnswers<NeedsYouFeedName> {
  /** PAN-7255: projects whose issue states are not known since the start, or (PAN-7680) that were not checked lately; absent without any. */
  issueStateGaps?: IssueStateGaps;
}

/** Free memory moves on every read, so only its band counts as a change. */
function restartChangeKey(data: { pressure?: { band?: unknown } | null }): unknown {
  const { pressure, ...rest } = data;
  return { ...rest, band: pressure?.band ?? null };
}

export function createNeedsYouState(
  sources: NeedsYouSources,
  emit: (revision: number) => void,
  readGaps: () => IssueStateGaps = () => NO_ISSUE_STATE_GAPS,
) {
  const gaps = (): Pick<NeedsYouFeeds, 'issueStateGaps'> => {
    const issueStateGaps = readGaps();
    return hasIssueStateGap(issueStateGaps) ? { issueStateGaps } : {};
  };
  const watched = Object.fromEntries(NEEDS_YOU_FEEDS.map((name) => [name, { read: sources[name] }])) as Record<NeedsYouFeedName, { read: () => unknown }>;
  const state = createWatchedReads('needs-you', { ...watched, backendRestart: { read: sources.backendRestart, changeKey: restartChangeKey } }, emit, gaps);
  return {
    ...state,
    read: async (wanted?: number, restMs?: (name: NeedsYouFeedName) => number): Promise<NeedsYouFeeds> => ({ ...await state.read(wanted, restMs), ...gaps() }),
    wake: (name: NeedsYouFeedName = 'pendingInput'): void => state.wake(name),
  };
}

/** The routes are imported on first use: they import services that import this module's callers. */
const defaultSources: NeedsYouSources = {
  async pendingInput() {
    const feed = await import('./needs-you-feed.js');
    feed.dropSettledConversationsPendingInput();
    const read = await feed.readConversationsPendingInputShared();
    if (read.status !== undefined) throw new Error(`the conversation feed answered ${read.status}`);
    return read.body;
  },
  agentRequests: async () => (await import('../routes/agent-requests.js')).handleAgentRequestList().body,
  // PAN-7201: every question. The route leaves them out for an agent, which may read only its own.
  questions: async () => (await (await import('./agent-questions.js')).agentQuestions.list({ kind: 'root-session' })).body,
  mcpSignIns: async () => ({ approvals: (await import('../../../lib/mcp/oauth-service.js')).mcpOAuthService.listApprovals() }),
  connectorRequests: async () => ({ requests: (await import('../connector-access-requests.js')).listPendingConnectorAccessRequests() }),
  connectorNotices: async () => ({ notices: (await import('../routes/connectors.js')).activeConnectorNotices() }),
  chatPlaces: async () => ({ places: (await import('./chat-places.js')).chatPlaceNotices() }),
  budgetHolds: async () => ({ holds: (await import('./budget-hold-list.js')).listedBudgetHolds() }),
  usageLimitHold: async () => (await import('./usage-limit-hold.js')).getUsageLimitHoldSnapshot(),
  connectionBreaks: async () => (await import('./connection-break.js')).getConnectionBreakSnapshot(),
  backendRestart: async () => (await import('./backend-restart-recovery.js')).getBackendRestartRecoverySnapshot(),
  fleet: async () => (await import('../routes/fleet-awareness.js')).buildFleetNeedsYou(),
  toApprove: async () => (await import('./approval-gate.js')).approvalGate.feed(),
};

const state = createNeedsYouState(defaultSources, (revision) => {
  try {
    getEventStore().emitOnly({ type: 'needs_you.changed', timestamp: new Date().toISOString(), payload: { revision } });
  } catch (error) {
    console.warn('[needs-you] change event not sent:', error instanceof Error ? error.message : error);
  }
}, () => issueStateGaps(listProjectsSync()));

export const readNeedsYouFeeds = state.read;
export const retainNeedsYouWatch = state.retain;
export const wakeNeedsYouWatch = state.wake;
export const needsYouRevision = state.revision;
/** PAN-7283: the combined list changed through something that is not one of the feeds. */
export const bumpNeedsYouRevision = state.bump;
