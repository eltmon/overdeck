/**
 * Budget reservations as the CLI, the agent tools and the dashboard show them
 * (PAN-7866 FR-6, FR-10). Reserved is an estimate and recorded is the sum of
 * `cost_events`; no view adds the two. With `[budgets] enforce` off there is
 * nothing to show and the ledger is not read.
 */
import type { BudgetReservationRow, WorkerReservation } from '@overdeck/contracts';

import { isAlive, isConfirmedDead, type LivenessVerdict } from '../agents/liveness.js';
import { checkpointState, deadlineOf } from './budget-checkpoint.js';
import { type LaunchRow, openLaunchOf } from './budget-launches.js';
import { budgetsEnforced } from './factory-limits-scopes.js';
import { budgetDatabase, costSince, heldUsd } from './factory-limits-store.js';

/** How long a settled reservation stays listed. */
export const SETTLED_LISTED_MS = 24 * 60 * 60_000;

const iso = (ms: number | null | undefined): string | null => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

function recordedUsd(row: LaunchRow): number {
  return row.settled_usd ?? costSince(budgetDatabase(), { kind: 'agent', agentId: row.agent_id }, row.reserved_at);
}

function agentStateOf(verdict: LivenessVerdict): BudgetReservationRow['agentState'] {
  if (verdict.alive) return 'running';
  return isConfirmedDead(verdict) ? 'stopped' : 'unknown';
}

/** Open reservations, then those settled in the last 24 hours; newest first in each. */
export async function listReservations(now: number = Date.now(), probe: (agentId: string) => Promise<LivenessVerdict> = isAlive): Promise<BudgetReservationRow[]> {
  if (!budgetsEnforced()) return [];
  const rows = budgetDatabase().prepare(
    "SELECT * FROM budget_launches WHERE status = 'open' OR settled_at >= ? ORDER BY status = 'open' DESC, reserved_at DESC, rowid",
  ).all(now - SETTLED_LISTED_MS) as LaunchRow[];
  // An agent can have an open row and settled ones: it is asked once.
  const verdicts = new Map([...new Set(rows.map((row) => row.agent_id))].map((agentId) =>
    [agentId, probe(agentId).catch((): LivenessVerdict => ({ alive: false, reason: 'runtime-indeterminate' }))]));
  return Promise.all(rows.map(async (row): Promise<BudgetReservationRow> => {
    const verdict = await verdicts.get(row.agent_id)!;
    return {
      id: row.id,
      agentId: row.agent_id,
      issueId: row.issue_id,
      role: row.role,
      estimateUsd: row.estimate_usd,
      recordedUsd: recordedUsd(row),
      heldUsd: row.status === 'open' ? heldUsd(budgetDatabase(), row) : 0,
      status: row.status,
      settleReason: row.settle_reason,
      agentState: agentStateOf(verdict),
      checkpoint: await checkpointState(row, verdict),
      checkpointAt: iso(row.checkpoint_at),
      deadlineAt: iso(deadlineOf(row)?.at),
      reservedAt: new Date(row.reserved_at).toISOString(),
      settledAt: iso(row.settled_at),
    };
  }));
}

/**
 * The agent's open reservation, for those who wait for it. Null without one, and
 * when the ledger cannot be read: a wait never fails because of its budget line.
 */
export function openReservationOf(agentId: string): WorkerReservation | null {
  try {
    if (!budgetsEnforced()) return null;
    const row = openLaunchOf(agentId);
    if (!row) return null;
    const requested = row.checkpoint_error === null && row.checkpoint_for !== null && row.checkpoint_for === deadlineOf(row)?.at;
    return { reservedUsd: row.estimate_usd, recordedUsd: recordedUsd(row), checkpointRequestedAt: requested ? iso(row.checkpoint_at) : null };
  } catch {
    return null;
  }
}
