/**
 * PAN-6517 D-19: open budget holds for Needs you. A hold is a work launch that a
 * hard budget refused; the operator resumes it with a logged adjustment
 * (`POST /api/budgets/holds/:id/resume`), then starts the issue again. Only a
 * root viewer polls, because both routes refuse every other credential.
 */
import { dashboardMutationJsonHeaders } from './wsTransport';
import type { BudgetHoldReason, BudgetHoldRow, BudgetReservationRow } from '@overdeck/contracts';
import { formatCost } from './displayCurrency';

export type { BudgetHoldReason, BudgetHoldRow, BudgetHoldScope } from '@overdeck/contracts';

export const BUDGET_HOLDS_QUERY_KEY = ['budget-holds'] as const;

/** Never throws: a refused or failed read shows no holds rather than breaking Needs you. */
export async function fetchBudgetHolds(signal?: AbortSignal): Promise<BudgetHoldRow[]> {
  try {
    const res = await fetch('/api/budgets/holds', { signal });
    if (!res.ok) return [];
    const body = await res.json() as { holds?: unknown };
    return Array.isArray(body.holds) ? body.holds as BudgetHoldRow[] : [];
  } catch {
    return [];
  }
}

export const BUDGET_RESERVATIONS_QUERY_KEY = ['budget-reservations'] as const;

/** PAN-7866: what workers and specialists reserved. Never throws: a refused or failed read shows none. */
export async function fetchBudgetReservations(signal?: AbortSignal): Promise<BudgetReservationRow[]> {
  try {
    const res = await fetch('/api/budgets/holds?reservations=1', { signal });
    if (!res.ok) return [];
    const body = await res.json() as { reservations?: unknown };
    return Array.isArray(body.reservations) ? body.reservations as BudgetReservationRow[] : [];
  } catch {
    return [];
  }
}

export interface BudgetResumeBody {
  add?: { usd?: number; minutes?: number; retries?: number };
  allowUnpriced?: boolean;
  reason: string;
}

/** Posts the resume; resolves to an error message, or null on success. */
export async function resumeBudgetHold(id: string, body: BudgetResumeBody): Promise<string | null> {
  try {
    const res = await fetch(`/api/budgets/holds/${encodeURIComponent(id)}/resume`, {
      method: 'POST',
      headers: await dashboardMutationJsonHeaders(),
      body: JSON.stringify(body),
    });
    if (res.ok) return null;
    const payload = await res.json().catch(() => ({})) as { error?: unknown };
    return typeof payload.error === 'string' ? payload.error : `HTTP ${res.status}`;
  } catch {
    return 'Could not reach the dashboard';
  }
}

/** The D-17 reason text, as the server words it. */
export function budgetHoldReasonText(hold: Pick<BudgetHoldRow, 'scope' | 'reason' | 'detail'>): string {
  const { detail } = hold;
  switch (hold.reason) {
    case 'spend-exhausted':
      return `spent ${formatCost(detail.settled ?? 0)} plus ${formatCost(detail.inFlight ?? 0)} in flight of ${formatCost(detail.limit ?? 0)}`;
    case 'reservation-short':
      return `${formatCost(suggestedBudgetAdd(hold))} short (needs ${formatCost(detail.estimate ?? 0)}, ${formatCost(Math.max(0, (detail.limit ?? 0) - (detail.settled ?? 0) - (detail.inFlight ?? 0)))} of ${formatCost(detail.limit ?? 0)} is free)`;
    case 'time-exhausted':
      return `${detail.used ?? 0} of ${detail.limit ?? 0} minutes used`;
    case 'retries-exhausted':
      return `${detail.used ?? 0} of ${detail.limit ?? 0} retries used`;
    case 'pricing-unknown':
      return `model ${detail.model ?? 'unknown'} has no price, so spend cannot be counted`;
    case 'limits-unreadable':
      return `the ${hold.scope} budget is invalid: ${detail.field ?? 'budget'}`;
  }
}

/** Which `add` field a hold needs, or null when it needs none (pricing and unreadable holds). */
export function budgetHoldMetric(reason: BudgetHoldReason): 'usd' | 'minutes' | 'retries' | null {
  if (reason === 'spend-exhausted' || reason === 'reservation-short') return 'usd';
  if (reason === 'time-exhausted') return 'minutes';
  if (reason === 'retries-exhausted') return 'retries';
  return null;
}

/** The smallest whole amount that brings the scope back under its limit, at least 1; the exact shortfall for a delegated launch. */
export function suggestedBudgetAdd(hold: Pick<BudgetHoldRow, 'reason' | 'detail'>): number {
  const { detail } = hold;
  const limit = detail.limit ?? 0;
  if (hold.reason === 'reservation-short') {
    // Rounded up to a cent, as the server words it in the refusal.
    const over = (detail.settled ?? 0) + (detail.inFlight ?? 0) + (detail.estimate ?? 0) - limit;
    return Math.max(1, Math.ceil(over * 100 - 1e-6)) / 100;
  }
  if (hold.reason === 'spend-exhausted') {
    const spent = (detail.settled ?? 0) + (detail.inFlight ?? 0);
    // With an estimate the launch fits at exactly the limit; without one, spend must stay below it.
    const over = (detail.estimate ?? 0) > 0 ? spent + (detail.estimate ?? 0) - limit : spent - limit + 0.01;
    return Math.max(1, Math.ceil(over));
  }
  if (hold.reason === 'time-exhausted' || hold.reason === 'retries-exhausted') {
    return Math.max(1, (detail.used ?? 0) + 1 - limit);
  }
  return 1;
}
