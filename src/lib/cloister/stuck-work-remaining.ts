/**
 * PAN-6963: the open xBRIEF work a stuck work agent still has, for the
 * Deacon's remaining-work nudge (`checkStuckWorkAgents` in deacon-lite.ts).
 *
 * A work agent that follows roles/work.md pushes every item before it closes
 * it, so an agent that ends its turn between items has nothing unpushed. Its
 * plan, merged with the continue file's item statuses, is what says work is
 * left. The next item is one already claimed (`pan task claim` records
 * `in_progress`; a plan may say `running`), else the first dispatchable item.
 * An item marked `blocked` is never the next one; `blocker-wake.ts` wakes the
 * agent when its blocker clears.
 */
import { Effect } from 'effect';

import { getDispatchableItems } from '../xbrief/dag.js';
import { readWorkspacePlan } from '../xbrief/io.js';

export interface OpenPlanWork {
  /** The item the agent should work on: the one it claimed, else the next to claim. */
  readonly nextItem: { readonly id: string; readonly title: string };
  /** True when `nextItem` is already claimed, so the agent stopped mid-item, not between items. */
  readonly inProgress: boolean;
  /** Top-level items that are neither completed nor cancelled. */
  readonly openCount: number;
}

const CLOSED_STATUSES = new Set(['completed', 'cancelled']);
const CLAIMED_STATUSES = new Set(['in_progress', 'running']);

/**
 * The workspace's open plan work, or null when there is no next item to
 * name: no plan, an unreadable plan, every item closed, or only blocked
 * items left.
 */
export async function readOpenPlanWork(workspacePath: string): Promise<OpenPlanWork | null> {
  const doc = await Effect.runPromise(readWorkspacePlan(workspacePath)).catch(() => null);
  if (!doc) return null;
  const claimed = doc.plan.items.find((item) => CLAIMED_STATUSES.has(item.status));
  const next = claimed ?? getDispatchableItems(doc, new Set())[0];
  if (!next) return null;
  const openCount = doc.plan.items.filter((item) => !CLOSED_STATUSES.has(item.status)).length;
  return { nextItem: { id: next.id, title: next.title }, openCount, inProgress: claimed !== undefined };
}
