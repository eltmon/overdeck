/**
 * The order-book items the Flywheel may start now (PAN-6956).
 *
 * This is the rule behind the order book page's "Starts next" label
 * (`src/dashboard/frontend/src/components/orders/itemStatus.ts`), in one pure
 * function the server and the CLI can call: an item is startable when its book
 * is the active one, it has not landed, it is not parked, its derived state
 * does not hold a pipeline slot, and `evaluateOrderDispatchEligibility` says it
 * may dispatch. The dispatch rule itself stays in `eligibility.ts`; this module
 * only adds the per-item guards the page applies before it asks that rule.
 *
 * Imports only `@overdeck/contracts` types and sibling `orders/` modules, so
 * `lint:circular` stays clean.
 */
import type { OrderBook } from '@overdeck/contracts';

import { evaluateOrderDispatchEligibility } from './eligibility.js';
import type { OrderBookPhase } from './phase.js';
import type { OrderBookProgress } from './types.js';

/**
 * Derived issue states that hold a pipeline slot: past planning, not yet
 * landed. The same set as the dashboard's `IN_FLIGHT_STATES`
 * (`src/dashboard/frontend/src/lib/pipeline-state.ts`); a parity test keeps
 * the two in step.
 */
export const ORDER_IN_FLIGHT_STATES: ReadonlySet<string> = new Set(['working', 'in-review', 'changes-requested', 'ready']);

export interface StartableOrderItemsInput {
  book: OrderBook;
  /** The book's derived phase (`deriveBookPhases`). Only an `active` book has startable items. */
  phase: OrderBookPhase;
  progress: OrderBookProgress;
  /** Terminal facts for prerequisites outside the book, by upper-case id. */
  prerequisiteTerminal: ReadonlyMap<string, boolean>;
  /** Derived issue state name by upper-case id, for the book items that have one. */
  states: ReadonlyMap<string, string>;
}

/** Landed, as the page counts it: the tracker issue is closed, or its derived state is merged or closed. */
export function isOrderItemLanded(closed: boolean | undefined, state: string | undefined): boolean {
  return closed === true || state === 'merged' || state === 'closed';
}

/** Upper-case ids of the startable items, Lane A before Lane B, each lane in book order. */
export function startableOrderItems(input: StartableOrderItemsInput): string[] {
  if (input.phase !== 'active') return [];
  const progressById = new Map(input.progress.items.map((item) => [item.issue.toUpperCase(), item]));
  const inFlightIssues = new Set(input.book.items
    .map((item) => item.issue.toUpperCase())
    .filter((id) => ORDER_IN_FLIGHT_STATES.has(input.states.get(id) ?? '')));

  return [...input.book.items]
    .sort((a, b) => a.lane.localeCompare(b.lane) || a.order - b.order)
    .map((item) => item.issue.toUpperCase())
    .filter((id) => {
      const progress = progressById.get(id);
      const state = input.states.get(id);
      if (isOrderItemLanded(progress?.closed, state)) return false;
      if (progress?.parked) return false;
      if (inFlightIssues.has(id)) return false;
      return evaluateOrderDispatchEligibility({
        book: input.book,
        progress: input.progress,
        issueId: id,
        inFlightIssues,
        prerequisiteTerminal: input.prerequisiteTerminal,
      }).eligible;
    });
}
