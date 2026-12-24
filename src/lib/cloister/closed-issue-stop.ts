/**
 * PAN-7311: when the closed-issue reaper may stop an issue's agents.
 *
 * - {@link issueClosedNow}: the tracker that holds the ticket says "closed" now
 *   (`readLiveTrackerIssueState`). Overdeck's own notes and the 5-minute cache
 *   (`isIssueClosed`) only decide whether it is asked, so the 60-second patrol
 *   costs no read for an open issue. No clear answer stops nothing; after an hour
 *   without one, the activity feed says so once.
 * - {@link stopAnswer}: an agent that worked in the last 10 minutes gets one line,
 *   and the Flywheel one, and is stopped at a later look. A conversation is never
 *   an issue's agent.
 *
 * In shadow mode the ticket stays open in the tracker on purpose, so the reaper
 * stops nothing there; close-out stops the agents itself. Everything here is kept
 * in memory: after a restart an agent is told again before it is stopped.
 */
import { emitActivityEntryOncePortable } from '../activity-logger.js';
import { deliverAgentMessage } from '../agents/delivery.js';
import { idleAgeMs } from '../agents/liveness.js';
import { FLYWHEEL_CONVERSATION_SESSION } from '../flywheel/constants.js';
import { isIssueClosed, readLiveTrackerIssueState } from './issue-closed.js';

/** Work younger than this earns a notice before the stop. */
export const RECENT_WORK_MS = 10 * 60_000;
/** The least time between the notice and the stop. */
export const STOP_NOTICE_MS = 2 * 60_000;
/** How long an "open" from the tracker outweighs a local note that says "closed". */
export const OPEN_RECHECK_MS = 5 * 60_000;
/** How long the tracker may give no clear answer before the feed says so. */
export const DOUBT_NOTICE_MS = 60 * 60_000;

export interface ClosedIssueStopDeps {
  maybeClosed: (issueId: string) => Promise<boolean>;
  liveState: (issueId: string) => Promise<'open' | 'closed'>;
  idleMs: (agentId: string) => number | null;
  /** Reaches a running session only; never resumes one. */
  tell: (session: string, message: string) => Promise<void>;
  announce: (id: string, message: string, issueId: string) => Promise<unknown>;
  now: () => number;
}

const defaultDeps: ClosedIssueStopDeps = {
  maybeClosed: (issueId) => isIssueClosed(issueId),
  liveState: (issueId) => readLiveTrackerIssueState(issueId),
  idleMs: (agentId) => idleAgeMs(agentId),
  tell: async (session, message) => {
    const delivery = await deliverAgentMessage(session, message, 'closed-issue-reaper');
    if (!delivery.ok) throw new Error(delivery.failure ?? delivery.path);
  },
  announce: (id, message, issueId) => emitActivityEntryOncePortable({ id, source: 'cloister', level: 'warn', audience: 'feed', message, issueId }),
  now: () => Date.now(),
};

const openUntil = new Map<string, number>();
const doubtSince = new Map<string, number>();
const noticeAt = new Map<string, number>();

export function _resetClosedIssueStopForTests(): void {
  openUntil.clear();
  doubtSince.clear();
  noticeAt.clear();
}

/** Whether the tracker that holds the ticket says "closed" now. Never throws. */
export async function issueClosedNow(issueId: string, overrides: Partial<ClosedIssueStopDeps> = {}): Promise<boolean> {
  const deps = { ...defaultDeps, ...overrides };
  if (deps.now() < (openUntil.get(issueId) ?? 0)) return false;
  if (!await deps.maybeClosed(issueId)) return false;
  let state: 'open' | 'closed';
  try {
    state = await deps.liveState(issueId);
  } catch (error) {
    const since = doubtSince.get(issueId) ?? deps.now();
    doubtSince.set(issueId, since);
    if (deps.now() - since >= DOUBT_NOTICE_MS) {
      const why = (error instanceof Error ? error.message : String(error)).split('\n')[0];
      await deps.announce(`closed-issue-doubt:${issueId}`, `Overdeck does not know whether ${issueId} is closed, so its agents and containers keep running. The tracker has given no clear answer for an hour: ${why}`, issueId).catch(() => undefined);
    }
    return false;
  }
  doubtSince.delete(issueId);
  if (state === 'open') openUntil.set(issueId, deps.now() + OPEN_RECHECK_MS);
  return state === 'closed';
}

/** `later`: it was told, or is told now; its issue keeps everything until then. */
export async function stopAnswer(agentId: string, issueId: string, overrides: Partial<ClosedIssueStopDeps> = {}): Promise<'stop' | 'later' | 'never'> {
  const deps = { ...defaultDeps, ...overrides };
  if (agentId.toLowerCase().startsWith('conv-')) return 'never';
  const told = noticeAt.get(agentId);
  // An older notice was for an earlier close: the issue was reopened meanwhile.
  if (told !== undefined && deps.now() - told < RECENT_WORK_MS) {
    if (deps.now() - told < STOP_NOTICE_MS) return 'later';
    noticeAt.delete(agentId);
    return 'stop';
  }
  const idle = deps.idleMs(agentId);
  if (idle === null || idle >= RECENT_WORK_MS) return 'stop';

  noticeAt.set(agentId, deps.now());
  const lines: Array<[string, string]> = [
    [agentId, `The tracker says that ${issueId} is closed, so Overdeck stops this agent in about ${STOP_NOTICE_MS / 60_000} minutes. Commit and push what you need now. If the issue should go on, reopen it in the tracker.`],
    [FLYWHEEL_CONVERSATION_SESSION, `[Deacon] ${agentId} still worked on ${issueId}, which the tracker says is closed. It was told, and is stopped in about ${STOP_NOTICE_MS / 60_000} minutes unless the issue is reopened.`],
  ];
  for (const [session, message] of lines) {
    await deps.tell(session, message).catch((error: unknown) => console.warn(`[deacon] could not tell ${session} about ${issueId}: ${error instanceof Error ? error.message : String(error)}`));
  }
  return 'later';
}
