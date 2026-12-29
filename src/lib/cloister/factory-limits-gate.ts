/**
 * The hard-budget launch gate (PAN-6517).
 *
 * Every work-agent launch site calls one of two functions before it stops an
 * agent or writes a launcher, a pane or agent state (D-9):
 * - `admitWorkLaunch` reserves the attempt (`spawnClaimedAgent`, `resumeAgent`,
 *   `restartAgent`, `recoverAgent`);
 * - `preflightWorkLaunch` checks without reserving (`performHandoff`, and the
 *   start route through `budgetPreflightResponse`, whose detached `pan start`
 *   then reserves in `spawnClaimedAgent`, so nothing is charged twice).
 *
 * Workers and specialists (PAN-7866) go through two more, which reserve in the
 * same ledger (`budget-launches.ts`):
 * - `admitDelegatedGroup` reserves launches that start together, all or none;
 * - `admitAgentRelaunch` admits one agent that starts now, by its role: a work
 *   agent to `admitWorkLaunch`, a worker or specialist to a group of one, and a
 *   swarm slot or any other role unchecked.
 *
 * With `[budgets] enforce` off (the default) all of them return `allowed` before any
 * other read (D-1). Otherwise they gather the launch's scopes: the run budget
 * pinned in the plan (`plan.metadata.workflow.resolved.budget`), the project's
 * `budget:` block in `projects.yaml`, and the running order book that lists the
 * issue (D-8: found with `listBooks`, never `membership()`). An unreadable
 * input pauses that scope with `limits-unreadable` (D-5). A refusal throws
 * `BudgetPausedError`; a database or input-read failure throws
 * `BudgetLedgerUnavailableError`. Neither ever records an agent failure.
 */
import { isAlive, isConfirmedDead, type LivenessVerdict } from '../agents/liveness.js';
import { readWorkspacePlanSync } from '../xbrief/io.js';
import type { XBriefDocument } from '../xbrief/types.js';
import { type GroupAdmission, isDelegatedRole, type LaunchMember, openLaunchesOfGroup, openLaunchOf, reserveLaunchGroup, settleLaunch } from './budget-launches.js';
import { reconcileBudgetLaunches } from './budget-reconcile.js';
import { type Admission, type HoldReason, pausedMessage, type PausedHold, type Refusal, resumeCommand } from './factory-limits.js';
import { budgetsEnforced, gatherDelegated, gatherLaunch } from './factory-limits-scopes.js';
import { budgetDatabase, LAUNCH_GRACE_MS, preflightRun, reserveRun } from './factory-limits-store.js';

export { budgetsEnforced };

/** A work launch refused by a budget. The message follows D-17. */
export class BudgetPausedError extends Error {
  readonly code = 'budget-paused';
  readonly holdIds: string[];
  readonly reasons: HoldReason[];

  constructor(readonly issueId: string, readonly holds: PausedHold[], reasons: HoldReason[]) {
    super(holds.map((hold) => pausedMessage(issueId, hold)).join(' '));
    this.name = 'BudgetPausedError';
    this.holdIds = holds.map((hold) => hold.holdId);
    this.reasons = reasons;
  }
}

/** The budget ledger or one of its inputs could not be read, so the launch is refused without a hold. */
export class BudgetLedgerUnavailableError extends Error {
  readonly code = 'budget-ledger-unavailable';

  constructor(issueId: string, cause: unknown) {
    super(`${issueId} cannot start: the budget ledger is unavailable (${cause instanceof Error ? cause.message : String(cause)}).`);
    this.name = 'BudgetLedgerUnavailableError';
  }
}

export interface AdmitInput {
  issueId: string;
  agentId: string;
  workspace: string;
  /** The selected model, checked for a price. */
  model?: string;
}

export interface PreflightInput {
  issueId: string;
  workspace: string;
  /** The plan the caller already read; read from the workspace when absent. */
  planDoc?: XBriefDocument | null;
  agentId?: string;
}

/** D-9: only a work agent that is not a swarm slot is a run attempt; review, test, plan, strike and slots never are. */
export function isBudgetedWorkAgent(state: { role?: string | null; slotItemId?: string; slotIndex?: number }): boolean {
  return (state.role ?? 'work') === 'work' && state.slotItemId === undefined && state.slotIndex === undefined;
}

/** A budget refusal or an unavailable ledger, as opposed to any other error. */
export function isBudgetRefusal(err: unknown): err is BudgetPausedError | BudgetLedgerUnavailableError {
  return err instanceof BudgetPausedError || err instanceof BudgetLedgerUnavailableError;
}

function readPlan(input: PreflightInput): XBriefDocument | null {
  return input.planDoc !== undefined ? input.planDoc : readWorkspacePlanSync(input.workspace);
}

function decide<T extends Admission | GroupAdmission>(issueId: string, run: () => T): Exclude<T, Refusal> {
  let admission: T;
  try {
    admission = run();
  } catch (err) {
    throw new BudgetLedgerUnavailableError(issueId.toUpperCase(), err);
  }
  if (admission.status === 'paused') throw new BudgetPausedError(issueId.toUpperCase(), admission.holds, admission.reasons);
  return admission as Exclude<T, Refusal>;
}

/** Checks every scope and reserves the attempt; throws `BudgetPausedError` on a refusal. */
export function admitWorkLaunch(input: AdmitInput): Admission {
  if (!budgetsEnforced()) return { status: 'allowed' };
  return decide(input.issueId, () => {
    const now = Date.now();
    const { scopes, attempt, estimate } = gatherLaunch(input.issueId, input.agentId, readWorkspacePlanSync(input.workspace), input.model ?? null, now);
    return reserveRun(scopes, attempt, estimate, now);
  });
}

/** The same checks without reserving (the model is not known yet, so pricing is skipped); throws on a refusal. */
export function preflightWorkLaunch(input: PreflightInput): Admission {
  if (!budgetsEnforced()) return { status: 'allowed' };
  return decide(input.issueId, () => {
    const now = Date.now();
    const agentId = input.agentId ?? `agent-${input.issueId.toLowerCase()}`;
    const { scopes, attempt, estimate } = gatherLaunch(input.issueId, agentId, readPlan(input), null, now);
    return preflightRun(scopes, attempt, estimate, now);
  });
}

export interface DelegatedGroupInput {
  issueId: string;
  /** Members that start together share it; the same id again reuses their open reservations. */
  groupId: string;
  /** The launch in words, for a refusal: "the review (5 reviewers)". */
  launch: string;
  /** What the hold calls the launch, when that is not its members' role. */
  launchRole?: string;
  members: readonly LaunchMember[];
}

async function reserveGroup(input: DelegatedGroupInput, launching: boolean): Promise<GroupAdmission> {
  // First give back what finished or died, also while the Deacon is paused. A member's own row stays: it is reused.
  try {
    await reconcileBudgetLaunches(Date.now(), { except: input.members.map((member) => member.agentId) });
  } catch (err) {
    throw new BudgetLedgerUnavailableError(input.issueId.toUpperCase(), err);
  }
  return decide(input.issueId, () => {
    const now = Date.now();
    const { scopes, attempt, estimate, workspace } = gatherDelegated(input.issueId, now);
    const { runKey, issueId, projectKey } = attempt;
    return reserveLaunchGroup(scopes, { ...input, runKey, issueId, projectKey, workspace, launching }, estimate, now);
  });
}

/** Reserves every member before any of them starts, or throws `BudgetPausedError` and reserves none. */
export async function admitDelegatedGroup(input: DelegatedGroupInput): Promise<GroupAdmission> {
  if (!budgetsEnforced()) return { status: 'allowed' };
  return reserveGroup(input, false);
}

/**
 * After a launch that failed: settles the group's reservations whose agent is
 * confirmed dead. One whose pane may exist stays reserved for the sweep. Never
 * throws, so the launch error stays the one the caller sees.
 */
export async function releaseUnlaunched(groupId: string, probe: (agentId: string) => Promise<LivenessVerdict> = isAlive): Promise<void> {
  if (!budgetsEnforced()) return;
  try {
    for (const row of openLaunchesOfGroup(groupId)) {
      // A launch older than the grace did start; the sweep tells how it ended.
      if (row.launched_at !== null && Date.now() - row.launched_at >= LAUNCH_GRACE_MS) continue;
      if (isConfirmedDead(await probe(row.agent_id))) settleLaunch(budgetDatabase(), row, 'launch-failed', Date.now());
    }
  } catch (err) {
    console.warn(`[budgets] could not release the reservations of ${groupId}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

export interface AgentLaunchInput {
  state: { id: string; role?: string | null; workspace: string; slotItemId?: string; slotIndex?: number; reviewRunId?: string };
  issueId: string;
  /** The selected model, checked for a price. */
  model?: string;
}

/** The check of one agent that is about to start, whatever its role; throws on a refusal. */
export async function admitAgentRelaunch({ state, issueId, model }: AgentLaunchInput): Promise<Admission | GroupAdmission> {
  if (!budgetsEnforced()) return { status: 'allowed' };
  if (isBudgetedWorkAgent(state)) return admitWorkLaunch({ issueId, agentId: state.id, workspace: state.workspace, model });
  const { role } = state;
  if (!isDelegatedRole(role)) return { status: 'allowed' };
  const groupId = groupOf(issueId, state);
  return reserveGroup({ issueId, groupId, launch: `${role === 'worker' ? 'worker' : `the ${role} agent`} ${state.id}`, members: [{ agentId: state.id, role, model }] }, true);
}

/** An agent that still holds a reservation starts in that group. */
function groupOf(issueId: string, state: AgentLaunchInput['state']): string {
  try {
    return openLaunchOf(state.id)?.group_id ?? state.reviewRunId ?? state.id;
  } catch (err) {
    throw new BudgetLedgerUnavailableError(issueId.toUpperCase(), err);
  }
}

export interface BudgetRefusalBody {
  success: false;
  code: 'budget-paused' | 'budget-ledger-unavailable';
  budgetPaused: boolean;
  holdIds: string[];
  reasons: HoldReason[];
  error: string;
  hint: string;
}

export interface BudgetRefusalResponse { status: 409 | 503; body: BudgetRefusalBody }

/** The HTTP answer for a launch that a budget refused; `null` for any other error. */
export function budgetRefusalResponse(err: BudgetPausedError | BudgetLedgerUnavailableError): BudgetRefusalResponse;
export function budgetRefusalResponse(err: unknown): BudgetRefusalResponse | null;
export function budgetRefusalResponse(err: unknown): BudgetRefusalResponse | null {
  if (err instanceof BudgetPausedError) {
    return {
      status: 409,
      body: {
        success: false,
        code: 'budget-paused',
        budgetPaused: true,
        holdIds: err.holdIds,
        reasons: err.reasons,
        error: err.message,
        hint: `An operator resumes it from Needs you, or with: ${err.holds[0] ? resumeCommand(err.holds[0]) : 'pan cost resume <holdId> --reason "<why>"'}`,
      },
    };
  }
  if (!(err instanceof BudgetLedgerUnavailableError)) return null;
  return {
    status: 503,
    body: {
      success: false,
      code: 'budget-ledger-unavailable',
      budgetPaused: false,
      holdIds: [],
      reasons: [],
      error: err.message,
      hint: 'Check ~/.overdeck/cloister.toml [budgets], projects.yaml and the order books, then start the issue again.',
    },
  };
}

/**
 * D-10: the start route's preflight. `null` admits; a pause is HTTP 409 with
 * `code: 'budget-paused'` (never 403, which unattended callers read as
 * unauthorized); an unavailable ledger is 503. Never throws.
 */
export function budgetPreflightResponse(input: PreflightInput): BudgetRefusalResponse | null {
  try {
    preflightWorkLaunch(input);
    return null;
  } catch (err) {
    return budgetRefusalResponse(isBudgetRefusal(err) ? err : new BudgetLedgerUnavailableError(input.issueId.toUpperCase(), err));
  }
}
