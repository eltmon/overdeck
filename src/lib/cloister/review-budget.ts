/**
 * The budget of a review (PAN-7866).
 *
 * A review run is one launch group: its parent and, in full mode, its lanes are
 * reserved together before any reviewer is stopped or started, or the review is
 * refused as a whole. The group id is the review run id. A refusal comes back as
 * `gated`, which every caller of the review door treats as deferred: the review
 * stays owed, live reviewers keep running, and one hold names what is missing.
 *
 * The recovery paths reserve through the same functions: missing lanes
 * (`review-convoy.ts`), a dead synthesis (`review-synthesis-recovery.ts`) and a
 * silent reviewer (`silent-reviewer-recovery.ts`). With `[budgets] enforce` off
 * every function here returns before any other read.
 *
 * `review-agent.ts` and `review-convoy.ts` import this module, so it imports
 * neither (`lint:circular`).
 */
import { existsSync } from 'node:fs';

import { loadConfigSync, resolveModel, type ReviewMode } from '../config-yaml.js';
import type { RuntimeName } from '../runtimes/types.js';
import type { LaunchMember } from './budget-launches.js';
import { admitDelegatedGroup, isBudgetRefusal, releaseUnlaunched } from './factory-limits-gate.js';
import { budgetsEnforced, gatherDelegated } from './factory-limits-scopes.js';
import { listOpenHolds } from './factory-limits-store.js';
import { REVIEW_SUB_ROLES, type ReviewSubRole } from './review-monitor.js';
import { reviewResumeDecision } from './review-resume-decision.js';
import { deriveReviewRunHead8 } from './review-run-head.js';
import { reviewerReportPaths } from './silent-reviewer-detect.js';

/** A review that a budget refused: nobody was started or stopped, and the review stays owed. */
export interface ReviewRefusal { success: false; gated: true; budgetHeld: true; message: string }

/** The answer for a budget refusal; null for any other error. */
export function reviewRefusal(err: unknown): ReviewRefusal | null {
  return isBudgetRefusal(err) ? { success: false, gated: true, budgetHeld: true, message: `Review dispatch deferred: ${err.message}` } : null;
}

const parentIdOf = (issueId: string): string => `agent-${issueId.toLowerCase()}-review`;

/** The model a fresh parent starts with, as `spawnRun` picks it. */
async function parentMember(issueId: string, model?: string): Promise<LaunchMember> {
  const { determineModel } = await import('../agents/provider-env.js');
  return { agentId: parentIdOf(issueId), role: 'review', model: determineModel({ model, role: 'review', spawnKey: `review:${issueId}` }) };
}

/** The lanes, each with the model `spawnReviewSubRoleForIssue` gives it. */
function laneMembers(issueId: string, subRoles: readonly ReviewSubRole[], model?: string): LaunchMember[] {
  return subRoles.map((subRole) => ({
    agentId: `${parentIdOf(issueId)}-${subRole}`,
    role: 'review',
    model: model ?? resolveModel('review', subRole, loadConfigSync().config),
  }));
}

async function reserveMembers(
  issueId: string,
  runId: string,
  members: readonly LaunchMember[],
  words: { launch: string; launchRole?: string } = { launch: `the review (${members.length} reviewer${members.length === 1 ? '' : 's'})` },
): Promise<ReviewRefusal | null> {
  try {
    await admitDelegatedGroup({ issueId, groupId: runId, ...words, members });
    return null;
  } catch (err) {
    const refused = reviewRefusal(err);
    if (refused) return refused;
    throw err;
  }
}

/** Reserves the missing lanes of a run as one group. */
export async function reserveReviewLanes(issueId: string, runId: string, subRoles: readonly ReviewSubRole[], model?: string): Promise<ReviewRefusal | null> {
  return budgetsEnforced() ? reserveMembers(issueId, runId, laneMembers(issueId, subRoles, model)) : null;
}

/** Reserves one reviewer that is started by itself; null at once when its group is reserved. Overdeck does not repeat a refused one. */
export async function reserveOneReviewer(issueId: string, runId: string, subRole: ReviewSubRole, model?: string): Promise<ReviewRefusal | null> {
  return budgetsEnforced() ? reserveMembers(issueId, runId, laneMembers(issueId, [subRole], model), { launch: `the ${subRole} reviewer`, launchRole: 'reviewer' }) : null;
}

/** Reserves the parent alone, for a run whose lanes all reported. `model` is the saved one when it is resumed. */
export async function reserveReviewParent(issueId: string, runId: string, model?: string): Promise<ReviewRefusal | null> {
  return budgetsEnforced() ? reserveMembers(issueId, runId, [await parentMember(issueId, model)]) : null;
}

/** The run's lanes that have no report file yet. */
function unreportedLanes(workspace: string, runId: string): ReviewSubRole[] {
  return REVIEW_SUB_ROLES.filter((subRole) => !reviewerReportPaths({ workspace, runId, subRole }).some((path) => existsSync(path)));
}

/**
 * Reserves what a reset of one reviewer starts again: for the parent the whole
 * review, for a lane also every other lane with no report and no pane, because
 * the recovery behind it starts all that are missing.
 */
export async function reserveReviewRestart(
  { issueId, workspace, runId, subRole }: { issueId: string; workspace: string; runId: string; subRole: string | undefined },
  readMode: () => Promise<ReviewMode>,
): Promise<ReviewRefusal | null> {
  if (!budgetsEnforced()) return null;
  if (REVIEW_SUB_ROLES.some((lane) => lane === subRole)) {
    const { agentPaneExists } = await import('../terminal-backends/launch.js');
    const missing = await Promise.all(unreportedLanes(workspace, runId).map(async (lane) =>
      (lane === subRole || !await agentPaneExists(`${parentIdOf(issueId)}-${lane}`).catch(() => true) ? [lane] : [])));
    return reserveReviewLanes(issueId, runId, missing.flat());
  }
  const lanes = await readMode() === 'full' ? laneMembers(issueId, REVIEW_SUB_ROLES) : [];
  return reserveMembers(issueId, runId, [await parentMember(issueId), ...lanes]);
}

export interface ReviewDoor {
  issueId: string;
  workspace: string;
  mode: ReviewMode;
  model?: string;
  harness?: RuntimeName;
}

export interface ReviewBudget {
  /**
   * Reserves the whole review; null when it may start. Asking again is free.
   * `allLanes` is for a parent that starts fresh, which starts every lane.
   */
  reserve(options?: { allLanes?: boolean }): Promise<ReviewRefusal | null>;
}

/** A review that starts nobody because an old reviewer stayed up. */
export interface ReviewNotReplaced { success: false; message: string; error: string }

/** Reserves the review, then stops the reviewers it replaces: a refusal leaves them running. Null when it may start. */
export async function reserveThenStop(budget: ReviewBudget, stop: () => Promise<{ failed: string[] }>): Promise<ReviewRefusal | ReviewNotReplaced | null> {
  const refused = await budget.reserve();
  if (refused) return refused;
  const { failed } = await stop();
  if (failed.length === 0) return null;
  return { success: false, message: `Review replacement aborted — could not stop ${failed.join(', ')}`, error: `Review sessions still live: ${failed.join(', ')}` };
}

/** Who this dispatch starts: a parent resumed in its own run relaunches only the lanes without a report. */
async function doorMembers(door: ReviewDoor, runId: string, fresh: boolean): Promise<{ members: LaunchMember[]; allLanes: boolean }> {
  const { getAgentState, getLatestSessionId } = await import('../agents.js');
  const parentId = parentIdOf(door.issueId);
  const saved = getAgentState(parentId);
  const resumes = !fresh && reviewResumeDecision({
    requestedModel: door.model,
    requestedHarness: door.harness,
    savedModel: saved?.model,
    savedHarness: saved?.harness,
    hasSavedState: !!saved,
    hasSavedSession: !!getLatestSessionId(parentId),
  });
  const parent = await parentMember(door.issueId, resumes ? saved?.model : door.model);
  if (door.mode !== 'full') return { members: [parent], allLanes: true };
  const sameRun = resumes && saved?.reviewRunId === runId;
  const lanes = sameRun ? unreportedLanes(door.workspace, runId) : REVIEW_SUB_ROLES;
  return { members: [parent, ...laneMembers(door.issueId, lanes, door.model)], allLanes: lanes.length === REVIEW_SUB_ROLES.length };
}

/** Runs one review dispatch with its budget; afterwards releases the reservations of members that did not start. */
export async function withReviewBudget<T>(door: ReviewDoor, run: (budget: ReviewBudget) => Promise<T>): Promise<T> {
  let reserved: { runId: string; allLanes: boolean } | undefined;
  const reserve: ReviewBudget['reserve'] = async ({ allLanes: fresh = false } = {}) => {
    if (!budgetsEnforced() || (reserved && (reserved.allLanes || !fresh))) return null;
    const head8 = await deriveReviewRunHead8(door.issueId, door.workspace);
    const runId = reserved?.runId ?? (head8 === 'unknown' ? parentIdOf(door.issueId) : `${parentIdOf(door.issueId)}-${head8}`);
    const { members, allLanes } = await doorMembers(door, runId, fresh);
    const refused = await reserveMembers(door.issueId, runId, members);
    if (!refused) reserved = { runId, allLanes };
    return refused;
  };
  try {
    return await run({ reserve });
  } finally {
    if (reserved) await releaseUnlaunched(reserved.runId);
  }
}

/**
 * Why asking for this issue's review again is pointless now: an open hold that
 * refuses it, or a ledger that cannot be read. Null when it may be asked.
 */
export function reviewBudgetHold(issueId: string): string | null {
  if (!budgetsEnforced()) return null;
  try {
    const scopes = new Set(gatherDelegated(issueId, Date.now()).scopes.map((scope) => scope.key));
    const hold = listOpenHolds().find((open) => scopes.has(open.scopeKey)
      && (open.reason !== 'reservation-short' || (open.issueId === issueId.toUpperCase() && open.detail.launchRole === 'review')));
    return hold ? `budget hold ${hold.id} (${hold.reason}) refuses its reviewers` : null;
  } catch (err) {
    return `the budget ledger is unavailable (${err instanceof Error ? err.message : String(err)})`;
  }
}
