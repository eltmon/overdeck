import { isActiveReviewerPane, presenceForPaneState } from '@overdeck/contracts';

import type { Agent, BackendPane, DerivedIssueState, DerivedIssueStateName, Issue } from '../types';
import { isInReviewAgain } from './issueTimes';

/**
 * Pipeline lanes. PAN-3917: every lane is now fed by one derived issue state —
 * there is no 'verifying' lane, because nothing derives "verifying on main".
 */
export type PipelineIssuePhase = 'ship' | 'review' | 'work' | 'plan' | 'ready' | 'todo';

/** The one place the nine derived states map onto lanes. Every surface imports this. */
export const PHASE_BY_DERIVED_STATE: Record<DerivedIssueStateName, PipelineIssuePhase> = {
  backlog: 'todo',
  parked: 'todo',
  planned: 'plan',
  working: 'work',
  'in-review': 'review',
  'changes-requested': 'review',
  ready: 'ship',
  merged: 'ship',
  closed: 'ship',
};

/**
 * An issue occupies a pipeline slot: past planning, not yet landed. The one
 * definition — order books, the merge-policy roster and capacity reads share it.
 */
export const IN_FLIGHT_STATES: ReadonlySet<DerivedIssueStateName> = new Set([
  'working',
  'in-review',
  'changes-requested',
  'ready',
]);

export function isIssueInFlight(derived?: DerivedIssueState | null): boolean {
  return !!derived && IN_FLIGHT_STATES.has(derived.state);
}

export function hasActualPendingQuestion(agent?: Pick<Agent, 'hasPendingQuestion' | 'pendingQuestionCount' | 'pendingQuestionPrompt'> | null): boolean {
  return agent?.hasPendingQuestion === true && ((agent.pendingQuestionCount ?? 0) > 0 || !!agent.pendingQuestionPrompt?.trim());
}

export function getPendingQuestionTitle(agent?: Pick<Agent, 'pendingQuestionCount' | 'pendingQuestionPrompt' | 'pendingQuestionReason'> | null): string {
  const prompt = agent?.pendingQuestionPrompt?.trim();
  if (prompt) {
    const firstLine = prompt.split('\n').find((line) => line.trim().length > 0)?.trim() ?? prompt;
    const prefix = agent?.pendingQuestionReason === 'tool_permission'
      ? 'Permission prompt'
      : agent?.pendingQuestionReason === 'planning_done'
        ? 'Planning complete'
        : agent?.pendingQuestionReason === 'confirmation'
          ? 'Confirmation prompt'
          : 'Awaiting input';
    return `${prefix}: ${firstLine}`;
  }
  const count = agent?.pendingQuestionCount || 1;
  return `Agent is waiting for user input (${count} question${count > 1 ? 's' : ''})`;
}

export function isAgentRunningStatus(status?: Agent['status'] | null): boolean {
  return status === 'running' || status === 'starting' || status === 'healthy' || status === 'warning';
}

export function isAgentProblemStatus(status?: Agent['status'] | null): boolean {
  return status === 'stuck' || status === 'stalled' || status === 'failed' || status === 'error' || status === 'unknown';
}

/** The issue is not moving and the operator has to look (FR-6 attention states). */
export function isIssueStuck(derived?: DerivedIssueState | null): boolean {
  return derived?.attention === 'stuck' || derived?.attention === 'api-error';
}

export function issueNeedsYou(derived?: DerivedIssueState | null): boolean {
  return derived?.attention === 'needs-you';
}

/**
 * Definition of Ready (PAN-1966): an issue is deliberately "ready to work" when
 * it carries a GitHub/GitLab `ready` label OR sits in a Linear `Todo` column
 * (stateType 'unstarted'). A raw open/backlog issue is NOT ready — readiness is
 * an explicit human act. See docs/PIPELINE-READY-AND-DONE.md.
 */
export function isPipelineReady(issue: Pick<Issue, 'labels' | 'stateType'>): boolean {
  return (issue.labels?.includes('ready') ?? false) || issue.stateType === 'unstarted';
}

/**
 * The issue's lane. The derived state decides it; the tracker's Definition of
 * Ready only splits unplanned work between the Ready and Backlog lanes.
 */
export function getPipelineIssuePhase(
  derived?: DerivedIssueState | null,
  issue?: Pick<Issue, 'labels' | 'stateType' | 'pipelineMembership'> | null,
): PipelineIssuePhase {
  // The canonical membership resolver still owns post-merge limbo — an issue
  // whose branch landed but whose tracker has not caught up (PAN-3341). It is
  // derived, not stored, so it outranks the tracker's lagging state.
  if (issue?.pipelineMembership?.available === true && issue.pipelineMembership.bucket === 'post_merge_limbo') {
    return 'ship';
  }
  if (!derived) return issue && isPipelineReady(issue) ? 'ready' : 'todo';
  if (derived.state === 'backlog' && issue && isPipelineReady(issue)) return 'ready';
  return PHASE_BY_DERIVED_STATE[derived.state];
}

/**
 * The ship-row's precise status, distinct from its lane (PAN-6349). A ship-lane
 * issue is either still mergeable, merged and still open, or closed —
 * the lane alone can't tell those apart, which is why the row wording collapsed
 * them all into "Ready to merge".
 */
export type ShipRowStatus = 'ready-to-merge' | 'merged' | 'closed';

export function shipRowStatus(
  derived?: Pick<DerivedIssueState, 'state'> | null,
  issue?: Pick<Issue, 'pipelineMembership'> | null,
): ShipRowStatus {
  if (issue?.pipelineMembership?.available === true && issue.pipelineMembership.bucket === 'post_merge_limbo') {
    return 'merged';
  }
  if (derived?.state === 'ready') return 'ready-to-merge';
  if (derived?.state === 'closed') return 'closed';
  return 'merged';
}

/** The lanes the pipeline board renders, in order. 'todo' (raw backlog) is never shown (PAN-1966). */
export const PIPELINE_BOARD_PHASES = ['ship', 'review', 'work', 'plan', 'ready'] as const satisfies readonly PipelineIssuePhase[];

export function derivedForIssue(
  derivedByIssueId: Record<string, DerivedIssueState>,
  issue: Pick<Issue, 'identifier'>,
): DerivedIssueState | undefined {
  return derivedByIssueId[issue.identifier] ?? derivedByIssueId[issue.identifier.toUpperCase()];
}

function priorityRank(priority: number) {
  return 5 - priority;
}

export function comparePipelineIssues(a: Issue, b: Issue): number {
  const priorityDelta = priorityRank(b.priority) - priorityRank(a.priority);
  if (priorityDelta !== 0) return priorityDelta;
  return b.updatedAt.localeCompare(a.updatedAt);
}

export function isClosedIssue(issue: Issue): boolean {
  const state = issue.state ?? issue.status;
  return issue.stateType === 'completed' || issue.stateType === 'canceled'
    || state === 'done' || state === 'canceled' || state === 'Canceled'
    || state === 'Closed' || state === 'Completed' || state === 'completed';
}

export function isOutsidePipeline(issue: Issue): boolean {
  return issue.pipelineMembership?.available !== false && issue.pipelineMembership
    ? issue.pipelineMembership.inPipeline !== true
    : isClosedIssue(issue);
}

/** First agent per issue, keyed by lowercase issue id — the row's agent on every pipeline surface. */
export function firstAgentByIssueId(agents: readonly Agent[]): Map<string, Agent> {
  const map = new Map<string, Agent>();
  for (const agent of agents) {
    const key = agent.issueId?.toLowerCase();
    if (key && !map.has(key)) {
      map.set(key, agent);
    }
  }
  return map;
}

/** Active issues grouped by board phase, each group sorted by comparePipelineIssues. */
export function groupPipelineIssues(
  issues: readonly Issue[],
  derivedByIssueId: Record<string, DerivedIssueState>,
): Record<(typeof PIPELINE_BOARD_PHASES)[number], Issue[]> {
  const groups = { ship: [], review: [], work: [], plan: [], ready: [] } as Record<(typeof PIPELINE_BOARD_PHASES)[number], Issue[]>;
  for (const issue of issues) {
    if (isOutsidePipeline(issue)) continue;
    const phase = getPipelineIssuePhase(derivedForIssue(derivedByIssueId, issue), issue);
    if (phase === 'todo') continue;
    groups[phase].push(issue);
  }
  for (const phase of PIPELINE_BOARD_PHASES) groups[phase].sort(comparePipelineIssues);
  return groups;
}

/** PAN-5934: upper-cased ids of issues with a running review, test or UAT pane. */
export function issueIdsWithLiveReviewer(panes: Iterable<BackendPane>): Set<string> {
  const ids = new Set<string>();
  for (const pane of panes) {
    if (pane.issue && isActiveReviewerPane(pane)) ids.add(pane.issue.toUpperCase());
  }
  return ids;
}

export type ReviewPhaseVerb = 'REVIEW RUNNING' | 'CHANGES REQUESTED' | 'DRAFT PR' | 'PR OUTSIDE PIPELINE' | 'AWAITING REVIEW';

/** PAN-5934: what a review-lane row truthfully says (FR-3 steps 2-6). Null: the pull request is approved, so nobody awaits a review. */
export function reviewPhaseVerb(derived: DerivedIssueState | undefined, reviewerLive: boolean): ReviewPhaseVerb | null {
  if (reviewerLive) return 'REVIEW RUNNING';
  if (derived?.state === 'changes-requested' && !isInReviewAgain(derived)) return 'CHANGES REQUESTED';
  if (derived?.pr?.isDraft === true) return 'DRAFT PR';
  if (derived?.prOutsidePipeline) return 'PR OUTSIDE PIPELINE';
  return derived?.pr?.approvedAtHead ? null : 'AWAITING REVIEW';
}

/** PAN-6067: pane roles that implement an issue. */
const WORK_PANE_ROLES: ReadonlySet<string> = new Set(['work', 'worker', 'strike']);
/** PAN-6067: agent-record roles that prove a work agent was launched (D-4: `worker` excluded). */
const WORK_AGENT_ROLES: ReadonlySet<string> = new Set(['work', 'strike']);
/** PAN-6067 D-10: how long a `starting` work record with no pane counts as a launch in progress. */
export const WORK_LAUNCH_GRACE_MS = 5 * 60_000;

/** PAN-6067: what the pane inventory says about an issue's work and plan agents. */
export interface IssueAgentActivity {
  /** A work, worker or strike pane is working or blocked. */
  workActive: boolean;
  /** A plan pane is working or blocked. */
  planActive: boolean;
  /** A work, worker, strike or plan pane is alive but neither working nor blocked. */
  idle: boolean;
}

/** PAN-6067 FR-1: per-issue agent activity, keyed by upper-cased issue id. Exited panes are ignored. */
export function agentActivityByIssue(panes: Iterable<BackendPane>): Map<string, IssueAgentActivity> {
  const byIssue = new Map<string, IssueAgentActivity>();
  for (const pane of panes) {
    if (!pane.issue || pane.role === undefined) continue;
    const isWork = WORK_PANE_ROLES.has(pane.role);
    if (!isWork && pane.role !== 'plan') continue;
    const presence = presenceForPaneState(pane.state);
    if (presence === 'ended') continue;
    const key = pane.issue.toUpperCase();
    const activity = byIssue.get(key) ?? { workActive: false, planActive: false, idle: false };
    if (presence === 'active') {
      if (isWork) activity.workActive = true;
      else activity.planActive = true;
    } else {
      activity.idle = true;
    }
    byIssue.set(key, activity);
  }
  return byIssue;
}

/** PAN-6067: what the agent records say about an issue's work agent. */
export type WorkAgentRecord = 'launching' | 'ran';

/** PAN-6067 FR-2: work/strike agent records per upper-cased issue id; a young `starting` record is a launch in progress. */
export function workAgentByIssue(agents: readonly Agent[], nowMs: number): Map<string, WorkAgentRecord> {
  const byIssue = new Map<string, WorkAgentRecord>();
  for (const agent of agents) {
    if (!agent.issueId || !agent.role || !WORK_AGENT_ROLES.has(agent.role)) continue;
    const key = agent.issueId.toUpperCase();
    const startedMs = agent.startedAt ? Date.parse(agent.startedAt) : Number.NaN;
    const launching = agent.status === 'starting' && Number.isFinite(startedMs) && nowMs - startedMs < WORK_LAUNCH_GRACE_MS;
    if (launching) byIssue.set(key, 'launching');
    else if (!byIssue.has(key)) byIssue.set(key, 'ran');
  }
  return byIssue;
}

/** PAN-6067 FR-3: the operator released the plan for pickup (PAN-2059 `released` label). */
export function hasReleasedLabel(issue: Pick<Issue, 'labels'>): boolean {
  return (issue.labels ?? []).some((label) => label.toLowerCase() === 'released');
}

export type AgentPhaseVerb = 'WORK RUNNING' | 'PLANNING' | 'AGENT IDLE' | 'WORK STARTING' | 'WORK STOPPED' | 'PLAN RELEASED' | 'PLAN READY' | 'NO AGENT';

export interface AgentPhaseFacts {
  activity?: IssueAgentActivity;
  /** `workAgentByIssue(...).get(issueId)`: undefined when no work or strike record exists. */
  workAgent?: WorkAgentRecord;
  /** `issue.planningComplete === true`. */
  planComplete: boolean;
  /** `hasReleasedLabel(issue)`. */
  released: boolean;
}

/** PAN-6067 FR-4: what a Work- or Plan-lane row truthfully says. */
export function agentPhaseVerb(phase: 'work' | 'plan', facts: AgentPhaseFacts): AgentPhaseVerb {
  if (facts.activity?.workActive) return 'WORK RUNNING';
  if (facts.activity?.planActive) return 'PLANNING';
  if (facts.activity?.idle) return 'AGENT IDLE';
  if (facts.workAgent === 'launching') return 'WORK STARTING';
  if (phase === 'work' && facts.workAgent === 'ran') return 'WORK STOPPED';
  if (phase === 'plan' || facts.planComplete) return facts.released ? 'PLAN RELEASED' : 'PLAN READY';
  return 'NO AGENT';
}
