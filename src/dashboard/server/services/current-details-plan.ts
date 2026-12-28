/**
 * The check plan of this server (`details-plan.ts`, PAN-7681), for those that only
 * ask it. Without the plan's own imports, so any module can read it.
 */
import type { DetailsPlan } from './details-plan.js';

let current: DetailsPlan | null = null;
let look: (() => Promise<unknown>) | null = null;

/** Null while the details are not started, and in a peer dashboard. */
export function detailsPlan(): DetailsPlan | null {
  return current;
}

/** `lookNow` gives the plan the decisions of now. */
export function setDetailsPlan(plan: DetailsPlan | null, lookNow: (() => Promise<unknown>) | null = null): void {
  current = plan;
  look = lookNow;
}

/** Resolves when the plan has the decisions of now, or could not get them. At once without a plan. */
export async function lookAtPlan(): Promise<void> {
  await look?.();
}
