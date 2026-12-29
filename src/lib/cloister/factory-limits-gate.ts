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
import { join } from 'node:path';

import type { OrderBook } from '@overdeck/contracts';

import { listBooks } from '../orders/resolver.js';
import { getProjectPanPaths } from '../pan-dir/paths.js';
import { extractPrefix } from '../issue-id.js';
import { homeOfSharedTicket } from '../project-tracker-type.js';
import { getIssuePrefix, getProjectSync, resolveProjectFromIssueSync } from '../projects.js';
import { readWorkflowPin } from '../xbrief/factory-recipes.js';
import { readWorkspacePlanSync } from '../xbrief/io.js';
import type { XBriefDocument } from '../xbrief/types.js';
import { type GroupAdmission, isDelegatedRole, type LaunchMember, openLaunchOf, reserveLaunchGroup } from './budget-launches.js';
import { loadCloisterConfigSync } from './config.js';
import {
  type Admission,
  type AttemptInput,
  type BudgetParse,
  type BudgetPeriod,
  bookScopeKey,
  type HoldReason,
  parseBookBudget,
  parseProjectBudget,
  parseRunBudget,
  pausedMessage,
  type PausedHold,
  periodStart,
  projectScopeKey,
  type Refusal,
  runScopeKey,
  type ScopeLimits,
} from './factory-limits.js';
import { type LaunchScope, preflightRun, reserveRun } from './factory-limits-store.js';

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

interface Gathered {
  scopes: LaunchScope[];
  attempt: AttemptInput;
  estimate: number;
}

function enforcementOn(): boolean {
  return loadCloisterConfigSync().budgets?.enforce === true;
}

/** `prefix.field`, or just `prefix` when the whole budget (field `budget`) was unreadable. */
function fieldPath(prefix: string, field: string): string {
  return field === 'budget' ? prefix : `${prefix}.${field}`;
}

/** The run budget pinned by PAN-6516, or the field that made it unreadable. */
function runLimits(planDoc: XBriefDocument | null): BudgetParse<ScopeLimits> {
  if (!planDoc) return { ok: true, limits: {} };
  const pin = readWorkflowPin(planDoc);
  if (pin.status === 'none') return { ok: true, limits: {} };
  if (pin.status === 'invalid') return { ok: false, field: 'plan.metadata.workflow' };
  const resolved: unknown = pin.pin.resolved;
  if (resolved === undefined) return { ok: true, limits: {} };
  if (typeof resolved !== 'object' || resolved === null || Array.isArray(resolved)) return { ok: false, field: 'plan.metadata.workflow.resolved' };
  const budget = (resolved as { budget?: unknown }).budget;
  if (budget === undefined) return { ok: true, limits: {} };
  const parsed = parseRunBudget(budget);
  return parsed.ok ? parsed : { ok: false, field: fieldPath('plan.metadata.workflow.resolved.budget', parsed.field) };
}

/** The period a project's budget block names, for its scope key even when the block is otherwise invalid. */
export function projectBudgetPeriod(raw: unknown): BudgetPeriod {
  const period = typeof raw === 'object' && raw !== null ? (raw as { period?: unknown }).period : undefined;
  return period === 'week' || period === 'month' ? period : 'day';
}

function readPlan(input: PreflightInput): XBriefDocument | null {
  return input.planDoc !== undefined ? input.planDoc : readWorkspacePlanSync(input.workspace);
}

function gather(issueId: string, agentId: string, planDoc: XBriefDocument | null, model: string | null, now: number): Gathered {
  const issue = issueId.toUpperCase();
  const reserve = loadCloisterConfigSync().budgets?.reserve_usd ?? 0;
  if (typeof reserve !== 'number' || !Number.isFinite(reserve) || reserve < 0) {
    throw new Error('budgets.reserve_usd must be a number of at least 0');
  }
  const scopes: LaunchScope[] = [{ kind: 'run', key: runScopeKey(issue), limits: runLimits(planDoc), spend: { kind: 'issue', issueId: issue } }];

  const resolved = resolveProjectFromIssueSync(issue);
  const projectKey = resolved?.projectKey ?? '';
  let bookId: string | undefined;
  if (resolved) {
    const project = getProjectSync(resolved.projectKey);
    if (project?.budget !== undefined) {
      const parsed = parseProjectBudget(project.budget);
      const period = parsed.ok ? parsed.limits.period : projectBudgetPeriod(project.budget);
      scopes.push({
        kind: 'project',
        key: projectScopeKey(resolved.projectKey, period, now),
        limits: parsed.ok ? { ok: true, limits: parsed.limits } : { ok: false, field: fieldPath('budget', parsed.field) },
        spend: {
          kind: 'prefix',
          prefix: getIssuePrefix(project) ?? extractPrefix(issue) ?? issue.split('-')[0]!,
          counts: (id) => {
            const home = homeOfSharedTicket(id);
            return home === undefined || home?.projectKey === resolved.projectKey;
          },
        },
        periodStart: periodStart(period, now),
      });
    }
    const book = listBooks(getProjectPanPaths(resolved.projectPath).panDir)
      .find((candidate: OrderBook) => candidate.status === 'running' && candidate.items.some((item) => item.issue.toUpperCase() === issue));
    if (book) {
      bookId = book.id;
      const parsed = book.settings.budget === undefined ? { ok: true as const, limits: {} } : parseBookBudget(book.settings.budget);
      scopes.push({
        kind: 'book',
        key: bookScopeKey(resolved.projectKey, book.id),
        limits: parsed.ok ? parsed : { ok: false, field: fieldPath('settings.budget', parsed.field) },
        spend: { kind: 'issues', issueIds: book.items.map((item) => item.issue.toUpperCase()) },
      });
    }
  }

  const attempt: AttemptInput = { runKey: runScopeKey(issue), issueId: issue, projectKey, agentId, model };
  if (bookId !== undefined) attempt.bookId = bookId;
  const planUid = planDoc?.plan?.uid;
  if (typeof planUid === 'string') attempt.planUid = planUid;
  return { scopes, attempt, estimate: reserve };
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
  if (!enforcementOn()) return { status: 'allowed' };
  return decide(input.issueId, () => {
    const now = Date.now();
    const { scopes, attempt, estimate } = gather(input.issueId, input.agentId, readWorkspacePlanSync(input.workspace), input.model ?? null, now);
    return reserveRun(scopes, attempt, estimate, now);
  });
}

/** The same checks without reserving (the model is not known yet, so pricing is skipped); throws on a refusal. */
export function preflightWorkLaunch(input: PreflightInput): Admission {
  if (!enforcementOn()) return { status: 'allowed' };
  return decide(input.issueId, () => {
    const now = Date.now();
    const agentId = input.agentId ?? `agent-${input.issueId.toLowerCase()}`;
    const { scopes, attempt, estimate } = gather(input.issueId, agentId, readPlan(input), null, now);
    return preflightRun(scopes, attempt, estimate, now);
  });
}

export interface DelegatedGroupInput {
  issueId: string;
  /** Members that start together share it; the same id again reuses their open reservations. */
  groupId: string;
  /** The launch in words, for a refusal: "the review (5 reviewers)". */
  launch: string;
  members: readonly LaunchMember[];
}

function reserveGroup(input: DelegatedGroupInput, launching: boolean): GroupAdmission {
  return decide(input.issueId, () => {
    const now = Date.now();
    // The run budget is pinned in the issue workspace's plan, not in a worker's worktree.
    const projectPath = resolveProjectFromIssueSync(input.issueId.toUpperCase())?.projectPath;
    const workspace = projectPath === undefined ? '' : join(projectPath, 'workspaces', `feature-${input.issueId.toLowerCase()}`);
    const planDoc = workspace === '' ? null : readWorkspacePlanSync(workspace);
    const { scopes, attempt, estimate } = gather(input.issueId, input.members[0]?.agentId ?? '', planDoc, null, now);
    const { runKey, issueId, projectKey } = attempt;
    return reserveLaunchGroup(scopes, { ...input, runKey, issueId, projectKey, workspace, launching }, estimate, now);
  });
}

/** Reserves every member before any of them starts, or throws `BudgetPausedError` and reserves none. */
export async function admitDelegatedGroup(input: DelegatedGroupInput): Promise<GroupAdmission> {
  if (!enforcementOn()) return { status: 'allowed' };
  return reserveGroup(input, false);
}

export interface AgentLaunchInput {
  state: { id: string; role?: string | null; workspace: string; slotItemId?: string; slotIndex?: number; reviewRunId?: string };
  issueId: string;
  /** The selected model, checked for a price. */
  model?: string;
}

/** The check of one agent that is about to start, whatever its role; throws on a refusal. */
export async function admitAgentRelaunch({ state, issueId, model }: AgentLaunchInput): Promise<Admission | GroupAdmission> {
  if (!enforcementOn()) return { status: 'allowed' };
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

/**
 * D-10: the start route's preflight. `null` admits; a pause is HTTP 409 with
 * `code: 'budget-paused'` (never 403, which unattended callers read as
 * unauthorized); an unavailable ledger is 503. Never throws.
 */
export function budgetPreflightResponse(input: PreflightInput): { status: 409 | 503; body: BudgetRefusalBody } | null {
  try {
    preflightWorkLaunch(input);
    return null;
  } catch (err) {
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
          hint: `An operator resumes it from Needs you, or with: pan cost resume ${err.holdIds[0] ?? '<holdId>'} --reason "<why>"`,
        },
      };
    }
    const message = err instanceof Error ? err.message : String(err);
    return {
      status: 503,
      body: {
        success: false,
        code: 'budget-ledger-unavailable',
        budgetPaused: false,
        holdIds: [],
        reasons: [],
        error: message,
        hint: 'Check ~/.overdeck/cloister.toml [budgets], projects.yaml and the order books, then start the issue again.',
      },
    };
  }
}
