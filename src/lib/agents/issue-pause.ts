/**
 * The issue pause (PAN-3911): what an operator pause of an issue's work agent
 * does to the issue's review and test agents, and what `pan unpause` does to
 * bring them back.
 *
 * - **Pause** stops the issue's running test agent and, when a review is in
 *   flight (the journal's last entry is `review.requested`,
 *   `review.dispatched` or `review.redispatched`: no verdict yet), its review
 *   convoy (lanes and synthesis parent). It records their ids next to the
 *   pause (`pauseStoppedAgents`) and journals `review.halted` when reviewers
 *   were stopped. Reviewers that already posted their verdict and sit warm at
 *   their prompt are left alone: stopping them would make unpause re-review a
 *   head that was already reviewed.
 * - **`review.halted`** ends the run for convoy recovery, which only relaunches
 *   lanes against the parent they were started with, and that parent is now
 *   stopped. Once the issue is unpaused by any door (`pan unpause`, the
 *   dashboard, `pan start --force`, Start with `clearGates`), stalled-review
 *   recovery re-requests a fresh review for a `review.halted` tail through the
 *   guarded review-request route, so a failed or skipped re-request never
 *   wedges the review.
 * - **Unpause** clears the operator-stop gate on those rows and starts the
 *   review again through the normal review-request door: a fresh synthesis
 *   parent and convoy for the current head. A test agent alone is re-dispatched
 *   through the test dispatch door.
 *
 * The specialists are stopped with cause `'system'`. `'operator'` would set
 * `stoppedByUser` on each of them, and `messageAgent` answers that gate by
 * saving mail for the next resume (PAN-8371), so a lane's `REVIEWER_*` signal
 * or a convoy notice would sit unread until then. The hold lives in one place instead: the
 * issue gate (`getIssuePause`), which `messageAgent` reads before it resumes a
 * reviewer this pause stopped, and which stalled-review recovery reads too.
 */
import { Effect } from 'effect';

import {
  clearAgentStoppedByUser,
  getAgentState,
  issuePauseAgentId,
  recordPauseStoppedAgents,
  type AgentState,
} from './agent-state.js';
import type { LivenessVerdict } from './liveness.js';

export interface AgentProblem {
  readonly agentId: string;
  readonly reason: string;
}

/** What the specialist sweep did. It never throws. */
export interface IssueSpecialistSweep {
  /** Agents that were running and are now stopped. */
  readonly stopped: string[];
  /** Agents whose terminal could not be closed; they may still be running. */
  readonly failed: AgentProblem[];
  /** Agents whose liveness could not be determined; left alone. */
  readonly unknown: AgentProblem[];
  /** Herdr panes of the issue's review/test roles that no agent row listed, closed by the second pass. */
  readonly closedPanes: string[];
}

const SPECIALIST_ROLES = ['review', 'test'] as const;
type SpecialistRole = (typeof SPECIALIST_ROLES)[number];

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Stop an issue's running review and test agents. "Running" is the liveness
 * oracle's answer (`isAlive`), not the row's status: a row that says `stopped`
 * over a live Herdr pane is running. An agent whose liveness is indeterminate
 * is reported as `unknown` and not touched, and then the Herdr second pass is
 * skipped too, since it would close that agent's pane.
 *
 * Lanes go first and the synthesis parent last, so a lane that reports while
 * it is being closed reaches a parent that is still alive.
 */
export async function stopIssueSpecialistAgents(
  issueId: string,
  roles: readonly SpecialistRole[] = SPECIALIST_ROLES,
): Promise<IssueSpecialistSweep> {
  const sweep: IssueSpecialistSweep = { stopped: [], failed: [], unknown: [], closedPanes: [] };
  const upperIssueId = issueId.trim().toUpperCase();
  if (!upperIssueId) return sweep;

  let agents: AgentState[];
  let isAlive: (agentId: string) => Promise<LivenessVerdict>;
  let closeIssuePanes: typeof import('../terminal-backends/launch.js').closeIssuePanes;
  let stopAgent: typeof import('./termination.js').stopAgent;
  try {
    const { listAgentStates } = await import('./queries.js');
    ({ isAlive } = await import('./liveness.js'));
    ({ closeIssuePanes } = await import('../terminal-backends/launch.js'));
    ({ stopAgent } = await import('./termination.js'));
    agents = listAgentStates();
  } catch (err) {
    sweep.unknown.push({ agentId: upperIssueId, reason: `could not list the issue's agents: ${errorText(err)}` });
    return sweep;
  }

  const parentId = `${issuePauseAgentId(upperIssueId)}-review`;
  const specialists = agents
    .filter((agent) => (roles as readonly string[]).includes(agent.role))
    .filter((agent) => (agent.issueId ?? '').trim().toUpperCase() === upperIssueId)
    .sort((a, b) => Number(a.id === parentId) - Number(b.id === parentId));

  for (const agent of specialists) {
    const verdict = await isAlive(agent.id).catch((): LivenessVerdict => ({ alive: false, reason: 'runtime-indeterminate' }));
    if (!verdict.alive) {
      if (verdict.reason === 'runtime-indeterminate') {
        sweep.unknown.push({ agentId: agent.id, reason: 'liveness could not be determined' });
      }
      continue;
    }
    try {
      const close = await Effect.runPromise(stopAgent(agent.id, 'system'));
      if (close.outcome === 'failed') sweep.failed.push({ agentId: agent.id, reason: close.reason });
      else sweep.stopped.push(agent.id);
    } catch (err) {
      sweep.failed.push({ agentId: agent.id, reason: errorText(err) });
    }
  }

  if (sweep.unknown.length === 0) {
    const closed = await closeIssuePanes(upperIssueId, { roles }).catch(() => [] as string[]);
    for (const id of closed) {
      if (sweep.stopped.includes(id)) continue;
      // The first close of this agent failed, but its pane is gone now.
      const failedAt = sweep.failed.findIndex((problem) => problem.agentId === id);
      if (failedAt >= 0) {
        sweep.failed.splice(failedAt, 1);
        sweep.stopped.push(id);
      } else {
        sweep.closedPanes.push(id);
      }
    }
  }
  return sweep;
}

/**
 * The pause half. Runs only when `agentId` is the issue's work agent, the one
 * `getIssuePause` reads; a swarm slot pause pauses the slot and nothing else.
 * Stops the review convoy only while a review is in flight (see the module
 * comment). Returns null when the pause is not an issue pause. Never throws.
 */
export async function haltIssueSpecialistsForPause(
  agentId: string,
  state: AgentState,
  source: string,
): Promise<IssueSpecialistSweep | null> {
  const issueId = state.issueId?.trim().toUpperCase();
  if (!issueId || state.role !== 'work' || agentId.trim().toLowerCase() !== issuePauseAgentId(issueId)) return null;

  const sweep = await stopIssueSpecialistAgents(issueId, await reviewInFlight(state.workspace) ? SPECIALIST_ROLES : ['test']);
  if (sweep.stopped.length === 0) return sweep;

  try {
    await Effect.runPromise(recordPauseStoppedAgents(agentId, sweep.stopped));
  } catch (err) {
    console.warn(`[agents] Could not record the agents the ${issueId} pause stopped: ${errorText(err)}`);
  }
  const reviewers = sweep.stopped.filter((id) => roleOf(id) === 'review');
  if (reviewers.length > 0 && state.workspace) {
    try {
      const { appendPipelineEntry } = await import('../cloister/pipeline-journal.js');
      appendPipelineEntry(state.workspace, {
        type: 'review.halted',
        issueId,
        source,
        data: { reason: 'issue paused', stopped: reviewers },
      });
    } catch (err) {
      console.warn(`[agents] Could not journal the halted ${issueId} review: ${errorText(err)}`);
    }
  }
  return sweep;
}

/** True when the workspace journal says a review is running with no verdict yet. Never throws. */
async function reviewInFlight(workspace: string | undefined): Promise<boolean> {
  if (!workspace) return false;
  try {
    const { isReviewInFlightEntry, lastPipelineEntry } = await import('../cloister/pipeline-journal.js');
    return isReviewInFlightEntry(lastPipelineEntry(workspace));
  } catch (err) {
    console.warn(`[agents] Could not read the pipeline journal in ${workspace}: ${errorText(err)}`);
    return false;
  }
}

function roleOf(agentId: string): string | undefined {
  try {
    return getAgentState(agentId)?.role;
  } catch {
    return undefined;
  }
}

/**
 * What a review re-request did. `noReviewNeeded`: the guarded route found
 * nothing to review (the issue is merged, or its head is already approved) and
 * did not start one; that is not a failure.
 */
export type ReviewRequestOutcome =
  | { requested: true; message?: string; /** PAN-5762: the route found a run already in flight and started nothing new. */ alreadyRunning?: boolean }
  | { requested: false; noReviewNeeded?: boolean; /** The route never answered (PAN-5762). */ unreachable?: boolean; /** The breaker for automatic requests is open: only the Review button gets through. */ buttonOnly?: boolean; reason: string };

/** The body `POST /api/review/:issueId/request` answers with, as far as the outcome needs it. */
export interface ReviewRequestRouteBody {
  success?: boolean;
  message?: string;
  error?: string;
  hint?: string;
  alreadyMerged?: boolean;
  alreadyPassed?: boolean;
  /** `/trigger` without force on a head that has its verdict. */
  alreadyReviewed?: boolean;
  requeued?: boolean;
  alreadyRunning?: boolean;
  notConverging?: boolean;
}

/**
 * Read the guarded review-request route's answer. The route answers 200 with
 * `success: false` for a merged issue and 200 with `alreadyPassed` when it
 * started nothing, so a 2xx alone is not a request.
 */
export function reviewRequestOutcomeFromRoute(ok: boolean, status: number, body: ReviewRequestRouteBody): ReviewRequestOutcome {
  const text = body.message ?? body.error ?? `the review route answered ${status}`;
  // PAN-7298: the author starts the next round of a loop that does not converge; nobody has to retry it.
  if (body.alreadyMerged === true || body.alreadyReviewed === true || body.notConverging === true) return { requested: false, noReviewNeeded: true, reason: text };
  if (!ok || body.success === false) {
    return { requested: false, ...(status === 429 ? { buttonOnly: true } : {}), reason: body.error ?? body.message ?? `the review route answered ${status}` };
  }
  if (body.alreadyPassed === true || body.requeued === true) return { requested: false, noReviewNeeded: true, reason: text };
  return { requested: true, ...(body.message ? { message: body.message } : {}), ...(body.alreadyRunning === true ? { alreadyRunning: true } : {}) };
}

/** What `restartIssueAfterUnpause` did. */
export interface UnpauseRestart {
  /** Rows whose operator-stop gate was cleared. */
  readonly clearedStopGates: string[];
  /** Set when the pause had stopped reviewers. */
  readonly review?: ReviewRequestOutcome;
  /** Set when the pause had stopped only a test agent. */
  readonly test?: { dispatched: true } | { dispatched: false; reason: string };
}

export interface UnpauseRestartDeps {
  /** The review-request door for the caller's process: the HTTP route from the CLI, the registered starter in the dashboard. */
  readonly requestReview: (issueId: string) => Promise<ReviewRequestOutcome>;
  /** Test seam; defaults to `dispatchTestAgentAndNotify`. */
  readonly dispatchTest?: (issueId: string, workspace?: string) => Promise<{ dispatched: true } | { dispatched: false; reason: string }>;
}

async function dispatchTestDefault(issueId: string, workspace?: string): Promise<{ dispatched: true } | { dispatched: false; reason: string }> {
  const { dispatchTestAgentAndNotify } = await import('../cloister/test-agent-queue.js');
  const result = await Effect.runPromise(dispatchTestAgentAndNotify(issueId, workspace, `feature/${issueId.toLowerCase()}`));
  return result.delivered ? { dispatched: true } : { dispatched: false, reason: result.reason ?? 'not dispatched' };
}

/**
 * The unpause half. `stateBefore` is the work agent's state read before the
 * pause was cleared. When the pause stopped review or test agents, this clears
 * their operator-stop gates and starts them again through the normal doors:
 * a review re-request (a fresh synthesis parent and convoy for the current
 * head, never convoy recovery against the stopped parent), or a test dispatch
 * when only the test agent was stopped. Returns null when the pause stopped
 * nothing. Never throws.
 */
export async function restartIssueAfterUnpause(
  stateBefore: AgentState,
  deps: UnpauseRestartDeps,
): Promise<UnpauseRestart | null> {
  const stopped = stateBefore.pauseStoppedAgents ?? [];
  const issueId = stateBefore.issueId?.trim().toUpperCase();
  if (stateBefore.paused !== true || stopped.length === 0 || !issueId) return null;

  const clearedStopGates: string[] = [];
  const roles = new Set<string>();
  for (const agentId of stopped) {
    const role = roleOf(agentId);
    if (role) roles.add(role);
    try {
      if (await Effect.runPromise(clearAgentStoppedByUser(agentId))) clearedStopGates.push(agentId);
    } catch (err) {
      console.warn(`[agents] Could not clear the stop gate on ${agentId}: ${errorText(err)}`);
    }
  }

  if (roles.has('review')) {
    const review = await deps.requestReview(issueId).catch((err): ReviewRequestOutcome => ({
      requested: false,
      reason: errorText(err),
    }));
    return { clearedStopGates, review };
  }
  if (roles.has('test')) {
    const dispatch = deps.dispatchTest ?? dispatchTestDefault;
    const test = await dispatch(issueId, stateBefore.workspace).catch((err) => ({
      dispatched: false as const,
      reason: errorText(err),
    }));
    return { clearedStopGates, test };
  }
  return { clearedStopGates };
}

/** One line per restart that did not happen, for the dashboard unpause response. */
export function describeUnpauseRestartProblems(restart: UnpauseRestart): string[] {
  const problems: string[] = [];
  if (restart.review && !restart.review.requested && restart.review.noReviewNeeded !== true) {
    problems.push(`review not re-requested: ${restart.review.reason}`);
  }
  if (restart.test && !restart.test.dispatched) problems.push(`test agent not re-dispatched: ${restart.test.reason}`);
  return problems;
}

/** One line per problem, for the CLI and the dashboard response. */
export function describeSweepProblems(sweep: IssueSpecialistSweep): string[] {
  return [
    ...sweep.failed.map(({ agentId, reason }) => `could not stop ${agentId}: ${reason}`),
    ...sweep.unknown.map(({ agentId, reason }) => `did not stop ${agentId}: ${reason}`),
  ];
}
