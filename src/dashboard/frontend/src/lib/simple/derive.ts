/**
 * PAN-2908 · C-SIMPLE — per-issue derivation for simple mode.
 *
 * Pure functions joining Issue × AgentSnapshot[] × DerivedIssueState into
 * the five user-facing states. Pages compose these; tests cover them without
 * rendering anything. Advanced-mode derivations (drawer/cockpit) stay
 * untouched — this is the simple-mode projection only.
 */
import type { AgentSnapshot } from '@overdeck/contracts';
import type { BackendPane, DerivedIssueState, Issue } from '../../types';
import { isEpicIssue } from '../epicIssue';
import { agentBuildsWords, agentStoppedReason, type IssueStateWords } from '../issueStateWords';
import { derivePipelineState, hasLivePane, type PipelineState } from '../issuePipelineState';
import { isAgentProblemStatus } from '../pipeline-state';
import { phaseRailState, type PhaseRailState } from './phases';
import { recordedStartFailure, startProblem, type StartProblem } from './startProblem';
import { userFacingDisplay, type NeedsYouReason, type StartHold, type UserFacingDisplay } from './userFacingState';

export interface SimpleIssueDerivation {
  issue: Issue;
  pipelineState: PipelineState;
  rail: PhaseRailState;
  display: UserFacingDisplay;
  /** The agent the UI talks to (running work > plan > review > test > ship, else newest). */
  primaryAgent: AgentSnapshot | undefined;
  /** First agent with an outstanding question/plan approval. Once a work agent exists, a planner idle at a bare turn end is not one (PAN-4670). */
  pendingInputAgent: AgentSnapshot | undefined;
  /** An agent is in a problem status — "Get it unstuck" recovers the agent. */
  agentStuck: boolean;
  /** The derived issue state raised an attention signal (stuck / api-error). */
  reviewStuck: boolean;
  /** Why the agent does not go on, for a list to say after the word; null when nothing is stuck. */
  stuckReason: string | null;
  agents: AgentSnapshot[];
  taskProgress: { completed: number; total: number } | null;
  costSoFar: number | null;
  prUrl: string | null;
  /** Plain-English expectation: elapsed + rough time-to-go from task progress. */
  expectation: string | null;
  /** Newest agent activity — for the Finished section. */
  activityAt: string | null;
  /** Nobody started it, or its plan is ready: a start is the next move unless something holds it back. */
  startable: boolean;
  hold: StartHold | null;
  /** A plan is written: a start starts the work instead of asking how to plan. */
  planned: boolean;
}

function formatDuration(mins: number): string {
  if (mins < 1) return '<1m';
  if (mins < 60) return `${Math.round(mins)}m`;
  const h = Math.floor(mins / 60);
  const m = Math.round(mins % 60);
  return m > 0 ? `${h}h ${m}m` : `${h}h`;
}

/**
 * C-SIMPLE expectations: honest, computable-locally only. Elapsed comes from
 * the agent's startedAt; time-to-go is a rough extrapolation from task
 * progress — never fabricated precision when there is no basis.
 */
export function deriveExpectation(
  agent: AgentSnapshot | undefined,
  taskProgress: { completed: number; total: number } | null,
  now = Date.now(),
): string | null {
  if (!agent?.startedAt) return null;
  const started = Date.parse(agent.startedAt);
  if (!Number.isFinite(started)) return null;
  const elapsedMin = (now - started) / 60_000;
  if (elapsedMin < 0) return null;
  const elapsed = `started ${formatDuration(elapsedMin)} ago`;
  if (taskProgress && taskProgress.completed > 0 && taskProgress.completed < taskProgress.total) {
    const remainingMin = elapsedMin * (taskProgress.total / taskProgress.completed - 1);
    return `${elapsed} · about ${formatDuration(remainingMin)} to go`;
  }
  return elapsed;
}

const ROLE_PRIORITY: Record<string, number> = { work: 0, plan: 1, review: 2, test: 3, ship: 4 };

function isRunning(agent: AgentSnapshot): boolean {
  return agent.status === 'running' || agent.status === 'starting';
}

function pickPrimaryAgent(agents: AgentSnapshot[]): AgentSnapshot | undefined {
  const running = agents
    .filter(isRunning)
    .sort((a, b) => (ROLE_PRIORITY[a.role ?? ''] ?? 9) - (ROLE_PRIORITY[b.role ?? ''] ?? 9));
  if (running.length > 0) return running[0];
  return [...agents].sort((a, b) => (b.lastActivity ?? '').localeCompare(a.lastActivity ?? ''))[0];
}

export function hasPendingInput(agent: AgentSnapshot): boolean {
  return (
    !!agent.pendingAskUserQuestion ||
    !!agent.pendingProposedPlan ||
    (agent.pendingInputCount ?? 0) > 0
  );
}

/**
 * True when the agent's only pending signal is `agentTurnEnded` — it stopped
 * talking, it did not ask anything. An idle plan agent always trips this once
 * planning finishes (agent-enrichment.ts adds the kind for interactive roles),
 * so simple mode must not read it as an open question. Unknown/absent kinds
 * stay conservative and report false.
 *
 * PAN-4371 — a confident Jev turn-end reading of `asks_operator` overrides
 * this to false: the server only attaches `turnEndAssessment` above
 * TURN_END_MIN_CONFIDENCE, so a real prose question is no longer mistaken
 * for a bare turn end.
 */
export function isBareTurnEnd(agent: AgentSnapshot): boolean {
  if (agent.pendingAskUserQuestion || agent.pendingProposedPlan) return false;
  // PAN-4371 — the server attaches this only above TURN_END_MIN_CONFIDENCE.
  if (agent.turnEndAssessment?.kind === 'asks_operator') return false;
  const kinds = agent.pendingInputKinds ?? [];
  return kinds.length > 0 && kinds.every((k) => k === 'agentTurnEnded');
}

/** Pipeline states only a work agent can produce: it finished and the work moved on. */
const POST_WORK_PIPELINE_STATES: ReadonlySet<PipelineState> = new Set<PipelineState>([
  'in_review_reviewers_running',
  'in_review_changes_requested',
  'in_review_approved',
  'ready_to_merge',
  'merged',
  'done',
  'canceled',
]);

/**
 * A work agent exists for the issue: its pane is live, or the pipeline has
 * moved past work. `in_progress_work_idle` alone proves nothing — finalize
 * commits the plan to the feature branch and any live pane (an idle planner
 * included) reads as `working`, so a planned-but-unstarted issue lands there
 * with no work agent at all.
 */
export function hasWorkAgent(pipelineState: PipelineState, panes: readonly BackendPane[]): boolean {
  return hasLivePane(panes, 'work') || POST_WORK_PIPELINE_STATES.has(pipelineState);
}

/** States `derivePipelineState` returns without consulting a live work pane. */
const PRE_WORK_PIPELINE_STATES: ReadonlySet<PipelineState> = new Set<PipelineState>([
  'generic',
  'planning_active',
  'planning_done_awaiting_work',
]);

/**
 * PAN-4670 — a live work pane outranks a derived state that has not caught
 * up: missing (`generic`) or still `planned`. Without this the base display
 * for those states offers Start work while the work agent runs.
 */
export function simplePipelineState(base: PipelineState, panes: readonly BackendPane[]): PipelineState {
  return hasLivePane(panes, 'work') && PRE_WORK_PIPELINE_STATES.has(base) ? 'in_progress_work_running' : base;
}

/**
 * The plan exists and the plan agent has stopped talking without asking
 * anything: nothing will happen until a human starts the work.
 *
 * Keyed on the written plan, NOT on the agent's process being dead. A finished
 * plan agent commonly sits idle at a live prompt for hours, which keeps the
 * machine in `planning_active` — so process state answers "is it alive", never
 * "is it still planning". Mid-planning there is no plan yet, so a turn-end
 * there is a real question and stays one.
 *
 * PAN-4670 — the card is only for a plan with no work agent. A planner that
 * stays alive at its prompt after finalize must not offer Start work while
 * the work agent runs.
 */
export function isPlanReadyToStart(
  issue: Issue,
  pendingInputAgent: AgentSnapshot | undefined,
  workAgentExists: boolean,
): boolean {
  if (issue.hasPlan !== true) return false;
  if (workAgentExists) return false;
  if (!pendingInputAgent || pendingInputAgent.role !== 'plan') return false;
  return isBareTurnEnd(pendingInputAgent);
}

/** PAN-8025: a plan is written, so a start starts the work. A plan can be on its branch only, its issue can be parked, or its work never began. */
export function isPlanned(issue: Issue | undefined, derived: DerivedIssueState | undefined): boolean {
  return issue?.hasPlan === true || derived?.state === 'planned' || derived?.planWritten === true || derived?.attention === 'work-not-started';
}

/** What the open page knows beyond the read model: `useStartIssue` and `useStartHold`. */
export interface PageStart {
  pending: boolean;
  problem: StartProblem | null;
  hold?: StartHold | null;
}

/** PAN-7978: a veto outranks an epic, that outranks blockers, and those outrank a parked issue, which can be started. */
function startHold(issue: Issue, derived: DerivedIssueState | undefined, fromPage: StartHold | null | undefined): StartHold | null {
  const labels = issue.labels ?? [];
  if (labels.includes('vetoed') || fromPage === 'vetoed') return 'vetoed';
  if (isEpicIssue(issue.title, labels)) return 'epic';
  if (fromPage) return fromPage;
  return derived?.state === 'parked' || labels.includes('parked') ? 'parked' : null;
}

/** States that a planner at work outranks: nothing was built yet. */
const BEFORE_WORK: ReadonlySet<PipelineState> = new Set<PipelineState>(['generic', 'planning_done_awaiting_work', 'in_progress_work_idle']);

/** `words`: what every list calls the state of the issue (`issueStateWords`). */
export function deriveSimpleIssue(
  issue: Issue,
  words: IssueStateWords,
  agents: AgentSnapshot[],
  derived?: DerivedIssueState | undefined,
  panes: readonly BackendPane[] = [],
  page?: PageStart,
): SimpleIssueDerivation {
  const primaryAgent = pickPrimaryAgent(agents);
  const agentStuck = agents.some((a) => isAgentProblemStatus(a.status));
  const reviewStuck = derived?.attention === 'stuck' || derived?.attention === 'api-error';
  const stuck = derived?.attention === 'api-error' ? 'api-error' : agentStuck || reviewStuck;

  const fromState = simplePipelineState(
    derivePipelineState({
      derived: derived ?? null,
      panes,
      issueCanonicalState: issue.state ?? issue.status ?? null,
    }),
    panes,
  );
  // PAN-7978: a planner is live and has no plan yet, so the issue is being planned, whatever its branch looks like.
  const pipelineState = derived?.plan === 'planning' && BEFORE_WORK.has(fromState) ? 'planning_active' : fromState;
  const workAgentExists = hasWorkAgent(pipelineState, panes);
  // PAN-8011: the state says that the work began, and its agent has stopped.
  const workBegan = workAgentExists || (pipelineState === 'in_progress_work_idle' && agents.some((a) => a.role === 'work'));
  // PAN-4670 — once work exists, a planner idle at a bare turn end is a
  // finished planner, not a question. Skip it so the display falls through
  // to the real pipeline state and a later agent's real question is found.
  const pendingInputAgent = agents.find(
    (a) => hasPendingInput(a) && !(workBegan && a.role === 'plan' && isBareTurnEnd(a)),
  );

  const planReadyToStart = isPlanReadyToStart(issue, pendingInputAgent, workBegan);
  const startable = !workAgentExists && (planReadyToStart || pipelineState === 'generic' || pipelineState === 'planning_done_awaiting_work');

  // A start shows until its agent is there. A failure says nothing about an issue that is being planned.
  const recorded = recordedStartFailure(derived);
  const pending = page ? page.pending : derived?.start?.phase === 'preparing';
  const problem = page ? page.problem : recorded && startProblem(recorded.raw);
  const planned = isPlanned(issue, derived);
  const step = derived?.start?.step ?? (planned ? 'work' : 'plan');
  const start = workAgentExists ? undefined
    : pending ? { phase: 'preparing' as const, step }
      : problem && (planReadyToStart || pipelineState !== 'planning_active') ? { phase: 'failed' as const, step, problem } : undefined;
  const hold = startHold(issue, derived, page?.hold);

  const costs = agents.map((a) => a.costSoFar).filter((c): c is number => typeof c === 'number');
  const lastAgentActivity = agents
    .map((a) => a.lastActivity)
    .filter((t): t is string => !!t)
    .sort()
    .at(-1);

  return {
    issue,
    pipelineState,
    rail: phaseRailState(pipelineState, derived?.plan),
    display: userFacingDisplay({
      // The work agent is live, and the state may not say so yet. The word stays, and so does what the state asks for (PAN-8028).
      words: pipelineState === 'in_progress_work_running' && !derived?.attention ? { ...words, ...agentBuildsWords(issue) } : words,
      pipelineState,
      pendingInput: !!pendingInputAgent,
      planReadyToStart,
      stuck,
      noAgent: agents.length === 0,
      start,
      hold: hold ?? undefined,
      planned,
    }),
    primaryAgent,
    pendingInputAgent,
    agentStuck,
    reviewStuck,
    stuckReason: stuck ? agentStoppedReason(stuck === 'api-error' ? 'api-error' : 'stuck') : null,
    agents,
    taskProgress: issue.taskCounts ?? null,
    costSoFar: costs.length > 0 ? costs.reduce((a, b) => a + b, 0) : null,
    expectation: deriveExpectation(primaryAgent, issue.taskCounts ?? null),
    prUrl: derived?.pr?.url ?? null,
    activityAt: lastAgentActivity ?? null,
    startable,
    hold,
    planned,
  };
}

/** Why a needs-you card is on home — owned by userFacingDisplay, not re-derived. */
export type NeedsYouKind = NeedsYouReason;

export interface SimpleHomeBuckets {
  needsYou: { derivation: SimpleIssueDerivation; kind: NeedsYouKind }[];
  working: SimpleIssueDerivation[];
  ready: SimpleIssueDerivation[];
  finished: SimpleIssueDerivation[];
}

const FINISHED_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Bucket every issue into the simple-home sections. Backlog/not-started issues
 * are intentionally absent — simple home is about work in motion; new work
 * starts from the composer.
 */
export function bucketSimpleHome(
  derivations: SimpleIssueDerivation[],
  now = Date.now(),
): SimpleHomeBuckets {
  const buckets: SimpleHomeBuckets = { needsYou: [], working: [], ready: [], finished: [] };
  for (const d of derivations) {
    switch (d.display.state) {
      case 'needs-you': {
        const kind: NeedsYouKind = d.display.needsYouReason ?? 'problems';
        buckets.needsYou.push({ derivation: d, kind });
        break;
      }
      case 'working':
        buckets.working.push(d);
        break;
      case 'ready':
        buckets.ready.push(d);
        break;
      case 'done': {
        const t = d.activityAt ? Date.parse(d.activityAt) : NaN;
        if (Number.isFinite(t) && now - t < FINISHED_WINDOW_MS) buckets.finished.push(d);
        break;
      }
      case 'not-started':
        break; // backlog stays out of simple home
    }
  }
  const byActivityDesc = (a: SimpleIssueDerivation, b: SimpleIssueDerivation) =>
    (b.activityAt ?? '').localeCompare(a.activityAt ?? '');
  buckets.working.sort(byActivityDesc);
  buckets.ready.sort(byActivityDesc);
  buckets.finished.sort(byActivityDesc);
  buckets.needsYou.sort((a, b) => byActivityDesc(a.derivation, b.derivation));
  return buckets;
}
