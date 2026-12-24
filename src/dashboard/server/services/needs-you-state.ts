/**
 * needs-you-state (PAN-7177) — one answer for the ten feeds behind "Needs
 * you", and one event when any of them changes.
 *
 * Each open tab used to poll nine routes every 5 s. Now, while at least one
 * domain-event subscriber is connected (`retainNeedsYouWatch`), the server
 * checks every source every 5 s, once for all tabs, and at once after a
 * hook that parks a conversation (`wakeNeedsYouWatch`). When a source's answer
 * differs, the revision goes up and `needs_you.changed` goes out (`emitOnly`:
 * derived runtime state, never stored). The page then reads
 * `GET /api/needs-you/feeds?revision=N`, which serves the answer that the check
 * already computed. A read without a revision, or with one from before this
 * server run, always reads the sources again.
 *
 * Sources are independent. One that fails or hangs never delays another source's
 * event; a read waits `READ_WAIT_MS` for it at most. A source whose last read
 * failed, or that has not answered yet, is left out of `feeds` and named in
 * `unanswered`, so that a page polls the feeds' own routes until it is back.
 */
import { settleWithin } from '../../../lib/time-limit.js';
import { listProjectsSync } from '../../../lib/projects.js';
import { getEventStore } from '../event-store.js';
import { type IssueStateGaps, issueStateGaps, NO_ISSUE_STATE_GAPS } from './issue-states-known.js';

export const NEEDS_YOU_FEEDS = [
  'pendingInput', 'agentRequests', 'questions', 'mcpSignIns', 'connectorRequests', 'connectorNotices',
  'budgetHolds', 'usageLimitHold', 'backendRestart', 'fleet',
] as const;
export type NeedsYouFeedName = (typeof NEEDS_YOU_FEEDS)[number];

/** Each source answers with the body of its own route. */
export type NeedsYouSources = Record<NeedsYouFeedName, () => unknown>;

export interface NeedsYouFeeds {
  revision: number;
  feeds: Partial<Record<NeedsYouFeedName, unknown>>;
  /** Feeds without a current answer: the last read failed, or none has finished yet. */
  unanswered: NeedsYouFeedName[];
  /** PAN-7255: projects whose issue states are not known since the start; absent when all are. */
  issueStateGaps?: IssueStateGaps;
}

export const CHECK_INTERVAL_MS = 5_000;
export const WAKE_DELAY_MS = 500;
export const READ_WAIT_MS = 3_000;
export const SOURCE_LIMIT_MS = 20_000;
/** Changes that land together go out as one event. */
export const EMIT_DELAY_MS = 50;

interface Slot {
  /** Absent before the first answer, and after a failed read. */
  answer?: { data: unknown; key: string };
  running?: Promise<void>;
  /** The read that starts when `running` ends: its callers asked after `running` began. */
  next?: Promise<void>;
}

/** What counts as a change. Free memory moves on every read, so only its band counts. */
function changeKey(name: NeedsYouFeedName, data: unknown): string {
  if (name !== 'backendRestart' || typeof data !== 'object' || data === null) return JSON.stringify(data) ?? '';
  const { pressure, ...rest } = data as { pressure?: { band?: unknown } | null };
  return JSON.stringify({ ...rest, band: pressure?.band ?? null });
}

export function createNeedsYouState(
  sources: NeedsYouSources,
  emit: (revision: number) => void,
  readGaps: () => IssueStateGaps = () => NO_ISSUE_STATE_GAPS,
) {
  const slots = Object.fromEntries(NEEDS_YOU_FEEDS.map((name) => [name, {}])) as Record<NeedsYouFeedName, Slot>;
  // Revisions of one server run start at its start time, so a page that outlives a restart never
  // meets the number it already holds. A number from before this run says nothing about it.
  const startRevision = Date.now();
  let revision = startRevision;
  let emitTimer: ReturnType<typeof setTimeout> | null = null;
  let wakeTimer: ReturnType<typeof setTimeout> | null = null;
  let checkTimer: ReturnType<typeof setInterval> | null = null;
  let watchers = 0;
  const woken = new Set<NeedsYouFeedName>();
  let gapsKey = JSON.stringify(NO_ISSUE_STATE_GAPS);

  const changed = (): void => {
    revision += 1;
    emitTimer ??= setTimeout(() => {
      emitTimer = null;
      emit(revision);
    }, EMIT_DELAY_MS);
  };

  const load = async (name: NeedsYouFeedName): Promise<void> => {
    try {
      const data = await settleWithin(
        (async () => sources[name]())(),
        SOURCE_LIMIT_MS,
        () => new Error(`no answer within ${SOURCE_LIMIT_MS / 1000} s`),
      );
      const key = changeKey(name, data);
      const before = slots[name].answer?.key;
      slots[name].answer = { data, key };
      if (key !== before) changed();
    } catch (error) {
      console.warn(`[needs-you] ${name} could not be read; pages poll it themselves:`, error instanceof Error ? error.message : error);
      if (!slots[name].answer) return;
      slots[name].answer = undefined;
      changed();
    }
  };

  /** Read one source. The answer is never older than this call. */
  const refresh = (name: NeedsYouFeedName): Promise<void> => {
    const slot = slots[name];
    if (slot.running) {
      slot.next ??= slot.running.then(() => { slot.next = undefined; return refresh(name); });
      return slot.next;
    }
    const running = load(name).then(() => { if (slot.running === running) slot.running = undefined; });
    slot.running = running;
    return running;
  };

  /** The periodic check: a source still being read is left alone. */
  const check = (): void => {
    const key = JSON.stringify(readGaps());
    if (key !== gapsKey) changed();
    gapsKey = key;
    for (const name of NEEDS_YOU_FEEDS) if (!slots[name].running) void refresh(name);
  };

  const gaps = (): Pick<NeedsYouFeeds, 'issueStateGaps'> => {
    const issueStateGaps = readGaps();
    return issueStateGaps.waiting.length + issueStateGaps.failed.length > 0 ? { issueStateGaps } : {};
  };

  const snapshot = (): NeedsYouFeeds => ({
    ...gaps(),
    revision,
    feeds: Object.fromEntries(NEEDS_YOU_FEEDS.flatMap((name) => {
      const answer = slots[name].answer;
      return answer ? [[name, answer.data]] : [];
    })),
    unanswered: NEEDS_YOU_FEEDS.filter((name) => !slots[name].answer),
  });

  return {
    /** Every feed's answer: the checked ones when they are at least as new as `wanted`, else read again now. */
    async read(wanted?: number): Promise<NeedsYouFeeds> {
      if (wanted !== undefined && wanted > startRevision && revision >= wanted) return snapshot();
      let timer: ReturnType<typeof setTimeout> | undefined;
      const limit = new Promise<void>((resolve) => { timer = setTimeout(resolve, READ_WAIT_MS); });
      await Promise.race([Promise.all(NEEDS_YOU_FEEDS.map(refresh)), limit]);
      clearTimeout(timer);
      return snapshot();
    },
    /** Check every 5 s until the returned release is called. */
    retain(): () => void {
      watchers += 1;
      checkTimer ??= setInterval(check, CHECK_INTERVAL_MS);
      let released = false;
      return () => {
        if (released) return;
        released = true;
        watchers -= 1;
        if (watchers > 0 || !checkTimer) return;
        clearInterval(checkTimer);
        checkTimer = null;
      };
    },
    /** This feed may have changed: check it soon, when a page is watching. The 5 s check finds a change without it. */
    wake(name: NeedsYouFeedName = 'pendingInput'): void {
      if (watchers === 0) return;
      woken.add(name);
      wakeTimer ??= setTimeout(() => {
        wakeTimer = null;
        const names = [...woken];
        woken.clear();
        for (const each of names) void refresh(each);
      }, WAKE_DELAY_MS);
    },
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
  budgetHolds: async () => ({ holds: (await import('./budget-hold-list.js')).listedBudgetHolds() }),
  usageLimitHold: async () => (await import('./usage-limit-hold.js')).getUsageLimitHoldSnapshot(),
  backendRestart: async () => (await import('./backend-restart-recovery.js')).getBackendRestartRecoverySnapshot(),
  fleet: async () => (await import('../routes/fleet-awareness.js')).buildFleetNeedsYou(),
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
