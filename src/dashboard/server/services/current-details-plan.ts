/**
 * The check plan of this server (`details-plan.ts`, PAN-7681), for those that only
 * ask it. Without the plan's own imports, so any module can read it.
 */
import type { DetailsPlan } from './details-plan.js';

let current: DetailsPlan | null = null;

/** Null while the details are not started, and in a peer dashboard. */
export function detailsPlan(): DetailsPlan | null {
  return current;
}

export function setDetailsPlan(plan: DetailsPlan | null): void {
  current = plan;
}
