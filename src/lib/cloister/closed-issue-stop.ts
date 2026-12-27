/**
 * PAN-7311: when the closed-issue reaper may stop an issue's agents.
 *
 * - {@link issueClosedNow}: the tracker that holds the ticket says "closed" now
 *   (`readLiveTrackerIssueState`). Overdeck's own notes and the polled issues
 *   only decide whether it is asked, so the 60-second patrol costs no read for an
 *   open issue. No clear answer stops nothing, and is asked for again ever more
 *   rarely; after an hour without one, the activity feed says so once.
 * - {@link stopAnswer}: an agent that worked in the last 10 minutes gets one line,
 *   and the Flywheel one, and is stopped at a later look. A conversation is never
 *   an issue's agent.
 *
 * In shadow mode the ticket stays open in the tracker on purpose, so the reaper
 * stops nothing there; close-out stops the agents itself. Everything here is kept
 * in memory: after a restart an agent is told again before it is stopped.
 */
import { randomUUID } from 'node:crypto';

import { Effect } from 'effect';

import { emitActivityEntryOncePortable } from '../activity-logger.js';
import { deliverAgentMessage } from '../agents/delivery.js';
import { idleAgeMs } from '../agents/liveness.js';
import { senderFromEnv } from '../terminal-backends/prompt-guard.js';
import { FLYWHEEL_CONVERSATION_SESSION } from '../flywheel/constants.js';
import { withGitHubEvent } from '../github-quota/event.js';
import { withNetworkLane } from '../network/network-call.js';
import { noAnswerBackoffMs, trackerGaveNoAnswer } from '../tracker/missing-answer.js';
import { isIssueClosed, readLiveTrackerIssueState } from './issue-closed.js';

/** Work younger than this earns a notice before the stop. */
export const RECENT_WORK_MS = 10 * 60_000;
/** The least time between the notice and the stop. */
export const STOP_NOTICE_MS = 2 * 60_000;
/** How long an "open" from the tracker outweighs a local note that says "closed". */
export const OPEN_RECHECK_MS = 5 * 60_000;
/** The wait after a tracker did not answer at all, for every issue: doubling from the first to the last. */
const NO_ANSWER_BACKOFF = { firstMs: 60_000, maxMs: 15 * 60_000 };
/** How long the tracker may give no clear answer before the feed says so. */
export const DOUBT_NOTICE_MS = 60 * 60_000;

export interface ClosedIssueStopDeps {
  maybeClosed: (issueId: string) => Promise<boolean>;
  liveState: (issueId: string) => Promise<'open' | 'closed'>;
  idleMs: (agentId: string) => number | null;
  /** Reaches a running session only; never resumes one. */
  tell: (session: string, message: string) => Promise<void>;
  /** Set for a worker that has no agent record: its line goes to its Herdr pane. */
  tellWorker?: (message: string) => Promise<void>;
  announce: (id: string, message: string, issueId: string) => Promise<unknown>;
  now: () => number;
}

/** The tracker's own word. It guards a stop, so it is sent in low-data mode too. */
export const askTracker = (issueId: string): Promise<'open' | 'closed'> =>
  withGitHubEvent('clean-up', issueId.toUpperCase(), () => withNetworkLane('foreground', () => readLiveTrackerIssueState(issueId)));

const defaultDeps: ClosedIssueStopDeps = {
  maybeClosed: (issueId) => isIssueClosed(issueId),
  liveState: askTracker,
  idleMs: (agentId) => idleAgeMs(agentId),
  tell: async (session, message) => {
    const delivery = await deliverAgentMessage(session, message, 'closed-issue-reaper');
    if (!delivery.ok) throw new Error(delivery.failure ?? delivery.path);
  },
  announce: (id, message, issueId) => emitActivityEntryOncePortable({ id, source: 'cloister', level: 'warn', audience: 'feed', message, issueId }),
  now: () => Date.now(),
};

const openUntil = new Map<string, number>();
const doubts = new Map<string, { since: number; said: boolean; why: string }>();
let unanswered = { count: 0, askAgainAt: 0 };
const notices = new Map<string, { at: number; issueId: string }>();

/** The issue is open: what was noted while it looked closed belongs to that close only. */
function forgetClose(issueId: string): void {
  doubts.delete(issueId);
  for (const [agentId, notice] of notices) if (notice.issueId === issueId) notices.delete(agentId);
}

export function _resetClosedIssueStopForTests(): void {
  openUntil.clear();
  unanswered = { count: 0, askAgainAt: 0 };
  doubts.clear();
  notices.clear();
}

/** Whether the tracker that holds the ticket says "closed" now. Never throws. */
export async function issueClosedNow(issueId: string, overrides: Partial<ClosedIssueStopDeps> = {}): Promise<boolean> {
  const deps = { ...defaultDeps, ...overrides };
  if (deps.now() < (openUntil.get(issueId) ?? 0)) return false;
  if (!await deps.maybeClosed(issueId)) {
    forgetClose(issueId);
    return false;
  }
  let state: 'open' | 'closed' | null = null;
  let why: string | undefined;
  if (deps.now() >= unanswered.askAgainAt) {
    try {
      state = await deps.liveState(issueId);
      unanswered = { count: 0, askAgainAt: 0 };
    } catch (error) {
      why = (error instanceof Error ? error.message : String(error)).split('\n')[0]!;
      if (trackerGaveNoAnswer(error)) {
        const count = unanswered.count + 1;
        unanswered = { count, askAgainAt: deps.now() + noAnswerBackoffMs(count, NO_ANSWER_BACKOFF) };
      }
    }
  }
  if (state === null) {
    const doubt = doubts.get(issueId) ?? { since: deps.now(), said: false, why: 'the tracker is not reachable' };
    doubts.set(issueId, doubt);
    if (why !== undefined) doubt.why = why;
    if (!doubt.said && deps.now() - doubt.since >= DOUBT_NOTICE_MS) {
      const result = await deps.announce(`closed-issue-doubt:${issueId}:${doubt.since}`, `Overdeck does not know whether ${issueId} is closed, so its agents and containers keep running. The tracker has given no clear answer for an hour: ${doubt.why}`, issueId).catch(() => 'failed');
      doubt.said = result !== 'failed';
    }
    return false;
  }
  doubts.delete(issueId);
  if (state === 'open') {
    forgetClose(issueId);
    openUntil.set(issueId, deps.now() + OPEN_RECHECK_MS);
  }
  return state === 'closed';
}

/** `deliverAgentMessage` finds agents by their record; a `pan spawn` worker has only its pane. */
export async function tellWorkerPane(paneId: string, message: string): Promise<void> {
  const { herdrBackend } = await import('../terminal-backends/herdr.js');
  const result = await Effect.runPromise(herdrBackend.prompt({ paneId }, message, { messageId: randomUUID(), sender: senderFromEnv() }));
  if (!('delivered' in result)) throw new Error(result.reason);
}

/** The agent is stopped: one that starts under the same name gets its own notice. */
export function forgetStopNotice(agentId: string): void {
  notices.delete(agentId);
}

/**
 * `later`: it was told, or is told now; its issue keeps everything until then.
 * `stop` stands until {@link forgetStopNotice}, since a worker's pane may have to
 * wait for the notice of another worker.
 */
export async function stopAnswer(agentId: string, issueId: string, overrides: Partial<ClosedIssueStopDeps> = {}): Promise<'stop' | 'later' | 'never'> {
  const deps = { ...defaultDeps, ...overrides };
  if (agentId.toLowerCase().startsWith('conv-')) return 'never';
  const told = notices.get(agentId)?.at;
  // An older notice was for an earlier close.
  if (told !== undefined && deps.now() - told < RECENT_WORK_MS) {
    return deps.now() - told < STOP_NOTICE_MS ? 'later' : 'stop';
  }
  const idle = deps.idleMs(agentId);
  if (idle === null || idle >= RECENT_WORK_MS) return 'stop';

  notices.set(agentId, { at: deps.now(), issueId });
  const minutes = STOP_NOTICE_MS / 60_000;
  const tell = (session: string, message: string, send = deps.tell) => send(session, message).then(() => true, (error: unknown) => {
    console.warn(`[deacon] could not tell ${session} about ${issueId}: ${error instanceof Error ? error.message : String(error)}`);
    return false;
  });
  const reached = await tell(agentId, `The tracker says that ${issueId} is closed, so Overdeck stops this agent in about ${minutes} minutes. Commit and push what you need now. If the issue should go on, reopen it in the tracker.`,
    deps.tellWorker && ((_session, message) => deps.tellWorker!(message)));
  await tell(FLYWHEEL_CONVERSATION_SESSION, `[Deacon] ${agentId} still worked on ${issueId}, which the tracker says is closed. It ${reached ? 'was told' : 'could not be told'}, and is stopped in about ${minutes} minutes unless the issue is reopened.`);
  return 'later';
}
