/**
 * The sweep that settles budget reservations of delegated launches (PAN-7866).
 *
 * Workers and reviewers stay warm after they finish, so "not running" does not
 * tell that a launch is over. The evidence per role (D-8):
 * - a worker: a report written since its last launch;
 * - a review parent or reviewer: its report file of the run, written since;
 * - every other role, and the tier supervisor: 10 minutes without work activity;
 * - all of them: a confirmed death, once the launch is past `LAUNCH_GRACE_MS`.
 *   An indeterminate probe settles nothing.
 *
 * Cost can arrive later than the evidence, so a finished launch is settled
 * after 60 seconds when its agent has recorded cost, else after 10 minutes
 * (D-9). Settling is one conditional UPDATE, so two sweeps settle a row once.
 *
 * The sweep then clears every `reservation-short` hold whose launch fits now
 * (D-7). It runs as a deacon-lite routine and before each delegated admission.
 * The launch gate imports it, so it imports no launch module (`lint:circular`).
 */
import { stat } from 'node:fs/promises';

import { formatUsd } from '@overdeck/contracts';

import { getAgentState } from '../agents/agent-state-read.js';
import { idleAgeMs, isAlive, isConfirmedDead, type LivenessVerdict } from '../agents/liveness.js';
import { listWorkerReports } from '../agents/worker/report.js';
import { type LaunchRow, openLaunches, settleLaunch } from './budget-launches.js';
import { budgetsEnforced, gatherDelegated } from './factory-limits-scopes.js';
import { budgetDatabase, clearHold, costSince, defaultAgentStatus, evaluateLimits, evaluateSpend, LAUNCH_GRACE_MS, type LaunchScope, listOpenHolds } from './factory-limits-store.js';
import { reviewerReportPaths } from './silent-reviewer-detect.js';

/** No work activity for this long means a test, ship or knowledge agent has finished. */
export const FINISHED_IDLE_MS = 10 * 60_000;
/** Claude Code records cost at once; this leaves the hook time for the last turn. */
export const COST_SETTLE_MS = 60_000;
/** Other harnesses arrive with the 5-minute cost sweep; after this no more is expected. */
export const LATE_COST_MS = 10 * 60_000;

export interface ReconcileDeps {
  probe?: (agentId: string) => Promise<LivenessVerdict>;
  idleAge?: (agentId: string, now: number) => number | null;
  /** Agents whose rows stay open: they are about to start in them again. */
  except?: readonly string[];
}

interface Evidence { reason: 'reported' | 'finished'; at: number }

async function reportedAt(row: LaunchRow): Promise<number | null> {
  const times = row.role === 'worker'
    ? (await listWorkerReports(row.agent_id)).map((report) => Date.parse(report.at))
    : await reviewReportTimes(row);
  // A relaunch in the same row works again: a report from before it says nothing about it.
  const since = times.filter((at) => at >= (row.launched_at ?? row.reserved_at));
  return since.length === 0 ? null : Math.min(...since);
}

async function reviewReportTimes(row: LaunchRow): Promise<number[]> {
  const state = getAgentState(row.agent_id);
  const paths = reviewerReportPaths({
    workspace: row.workspace,
    runId: row.group_id,
    subRole: state?.reviewSubRole,
    reviewOutputPath: state?.reviewRunId === row.group_id ? state.reviewOutputPath : undefined,
  });
  const files = await Promise.all(paths.map((path) => stat(path).catch(() => null)));
  // Whole milliseconds, as the ledger stores them.
  return files.flatMap((file) => (file ? [Math.ceil(file.mtimeMs)] : []));
}

/** A review run's row belongs to the run's group; a tier supervisor has no run and is judged by its activity. */
function writesReport(row: LaunchRow): boolean {
  return row.role === 'worker' || (row.role === 'review' && row.group_id !== row.agent_id);
}

async function evidenceOf(row: LaunchRow, now: number, idleAge: (agentId: string, now: number) => number | null): Promise<Evidence | null> {
  if (writesReport(row)) {
    const at = await reportedAt(row);
    return at === null ? null : { reason: 'reported', at };
  }
  const idle = idleAge(row.agent_id, now);
  if (row.launched_at === null || idle === null) return null;
  const at = Math.max(now - idle, row.launched_at) + FINISHED_IDLE_MS;
  return at > now ? null : { reason: 'finished', at };
}

/** Why the row can be settled now, or null while it cannot. */
async function settleReason(row: LaunchRow, now: number, deps: ReconcileDeps): Promise<string | null> {
  const evidence = await evidenceOf(row, now, deps.idleAge ?? idleAgeMs);
  if (evidence) {
    const age = now - evidence.at;
    if (age >= LATE_COST_MS) return evidence.reason;
    const recorded = costSince(budgetDatabase(), { kind: 'agent', agentId: row.agent_id }, row.reserved_at) > 0;
    return age >= COST_SETTLE_MS && recorded ? evidence.reason : null;
  }
  if (now - (row.launched_at ?? row.reserved_at) < LAUNCH_GRACE_MS) return null;
  const liveness = await (deps.probe ?? isAlive)(row.agent_id).catch((): LivenessVerdict => ({ alive: false, reason: 'runtime-indeterminate' }));
  if (!isConfirmedDead(liveness)) return null;
  return row.launched_at === null ? 'launch-failed' : 'died';
}

/** Clears the holds of launches that fit now; reads only, so a launch that still does not fit keeps its hold. */
function clearShortHolds(now: number): string[] {
  const db = budgetDatabase();
  const actions: string[] = [];
  const open = openLaunches(db);
  for (const hold of listOpenHolds(db)) {
    if (hold.reason !== 'reservation-short') continue;
    let scopes: LaunchScope[];
    try {
      // A scope that no longer limits the issue (an ended period, a closed book) holds nothing back.
      scopes = gatherDelegated(hold.issueId, now).scopes.filter((scope) => scope.key === hold.scopeKey);
    } catch {
      continue; // One issue's unreadable files keep its own hold open and refuse nobody else's launch.
    }
    const failures = evaluateSpend(db, evaluateLimits(db, scopes), {
      estimate: hold.detail.estimate ?? 0, isRetry: false, now, delegated: true,
      // As at the refusal: what the launch's own agents hold is part of its estimate.
      exclude: new Set(open.filter((row) => hold.detail.agentIds?.includes(row.agent_id)).map((row) => row.id)),
      readStatus: defaultAgentStatus,
    });
    if (failures.length === 0 && clearHold(hold.id, 'system:fits', now, db)) {
      actions.push(`budget: ${hold.detail.launch ?? 'the launch'} of ${hold.issueId} fits its ${hold.kind} budget again; cleared hold ${hold.id}`);
    }
  }
  return actions;
}

/** Settles what finished or died and clears the holds that this makes room for; returns one line per change. */
export async function reconcileBudgetLaunches(now: number = Date.now(), deps: ReconcileDeps = {}): Promise<string[]> {
  if (!budgetsEnforced()) return [];
  const db = budgetDatabase();
  const rows = openLaunches(db).filter((row) => !deps.except?.includes(row.agent_id));
  const reasons = await Promise.all(rows.map((row) => settleReason(row, now, deps)));
  const actions: string[] = [];
  rows.forEach((row, index) => {
    const reason = reasons[index];
    if (reason && settleLaunch(db, row, reason, now)) {
      actions.push(`budget: settled the ${formatUsd(row.estimate_usd)} reservation of ${row.agent_id} (${reason})`);
    }
  });
  return [...actions, ...clearShortHolds(now)];
}
