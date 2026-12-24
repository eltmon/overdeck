/**
 * The order-book summary in the Flywheel status (PAN-6956).
 *
 * `pan flywheel status --json` hands the loop `orderBook`: the active book's
 * derived phase, its landed count as the order book page counts it, and
 * `startable`, the items the page labels "Starts next" (`startableOrderItems`).
 *
 * The facts behind it (which issues are closed or parked, which prerequisites
 * are terminal) live in the dashboard's shared issue service. A one-shot CLI
 * process has no such service, so reading them in the CLI reported every item
 * as open (`landed: 0`). So:
 *
 * - The dashboard reads the book in-process (`readActiveOrderBookView`) and
 *   computes `startable` from the same derived issue states as the page.
 * - The CLI takes `orderBook` from the dashboard's `GET /api/flywheel/status`
 *   (`fetchDashboardOrderBook`). When the dashboard does not answer, it falls
 *   back to a local read without `startable`: an unknown list is absent,
 *   never guessed.
 */
import type { FlywheelOrderBookSummary, OrderBook } from '@overdeck/contracts';

import type { OrderBookPhase } from '../orders/phase.js';
import { isOrderItemLanded, startableOrderItems } from '../orders/startable.js';
import type { OrderBookProgress } from '../orders/types.js';

/** The facts the page reads for one book: the same fields `GET /api/orders` adds to it. */
export interface ActiveOrderBookView {
  book: OrderBook;
  phase: OrderBookPhase;
  progress: OrderBookProgress;
  /** Prerequisites outside the book, by upper-case id: closed or parked. */
  prerequisiteTerminal: ReadonlyMap<string, boolean>;
}

const DASHBOARD_ORDER_BOOK_TIMEOUT_MS = 20_000;

/**
 * The active book (`deriveBookPhases`) with its progress and prerequisite facts.
 * Right only in a process whose shared issue service runs: the dashboard, or a
 * CLI that started the store first. Null when there is no active book.
 *
 * PAN-6395: `bookId` names a bound book instead (any book not `complete`), so
 * `pan backlog next --book <id>` feeds the same eligibility input. Null when no
 * such book exists.
 */
export async function readActiveOrderBookView(panDir: string, opts: { bookId?: string } = {}): Promise<ActiveOrderBookView | null> {
  const { listBooks, computeBookProgress, backfillUnknownOrderIssues, liveOrderIssueLookup, orderIssueLanding, readBookSpanningLandings, releasesDependents } = await import('../orders/resolver.js');
  const { currentOrderBook, isBookFinished } = await import('../orders/phase.js');
  let books: OrderBook[];
  try {
    books = listBooks(panDir);
  } catch {
    return null;
  }
  await backfillUnknownOrderIssues(books);
  // PAN-6944: a tracker-closed spanning issue lands only with its full merge proof.
  const landings = await readBookSpanningLandings(books);
  // The book `deriveBookPhases` calls `active`, by the same rule. The finished
  // check runs only on the ready books it reaches: the status route is polled
  // every few seconds, and each progress read scans the issue cache.
  const progressById = new Map<string, OrderBookProgress>();
  const progressOf = (candidate: OrderBook): OrderBookProgress => {
    let progress = progressById.get(candidate.id);
    if (!progress) {
      progress = computeBookProgress(candidate, undefined, landings);
      progressById.set(candidate.id, progress);
    }
    return progress;
  };
  const current = currentOrderBook(books, (candidate) => isBookFinished(progressOf(candidate)));
  const book = opts.bookId
    ? books.find((candidate) => candidate.id === opts.bookId && candidate.status !== 'complete') ?? null
    : current;
  if (!book) return null;
  const prerequisiteIds = [...new Set(book.items.flatMap((item) => item.prereqs.map((prereq) => prereq.toUpperCase())))];
  const prerequisiteState = prerequisiteIds.length > 0 ? liveOrderIssueLookup(prerequisiteIds) : new Map();
  return {
    book,
    phase: book === current ? 'active' : book.status === 'draft' ? 'draft' : 'queued',
    progress: progressOf(book),
    prerequisiteTerminal: new Map(prerequisiteIds.map((issue) => {
      const state = prerequisiteState.get(issue);
      return [issue, state ? releasesDependents(orderIssueLanding(issue, state, landings)) : false] as const;
    })),
  };
}

/** Upper-case ids of the book's items not closed in the tracker: the only ones whose derived state can change the summary. */
export function openOrderItemIds(view: ActiveOrderBookView): string[] {
  const closed = new Set(view.progress.items.filter((item) => item.closed).map((item) => item.issue.toUpperCase()));
  return view.book.items.map((item) => item.issue.toUpperCase()).filter((id) => !closed.has(id));
}

/**
 * The summary for `view`. With `states` (derived state name by upper-case id),
 * `landed` counts a merged-but-open item as the page does and `startable` is
 * filled in; without them `startable` is absent.
 */
export function summarizeOrderBook(
  view: ActiveOrderBookView,
  states?: ReadonlyMap<string, string>,
): FlywheelOrderBookSummary {
  const closedById = new Map(view.progress.items.map((item) => [item.issue.toUpperCase(), item.closed]));
  const landed = states
    ? view.book.items.filter((item) => {
        const id = item.issue.toUpperCase();
        return isOrderItemLanded(closedById.get(id), states.get(id));
      }).length
    : view.progress.landed;
  return {
    id: view.book.id,
    name: view.book.name,
    status: view.phase,
    landed,
    total: view.progress.total,
    ...(states ? { startable: startableOrderItems({ ...view, states }) } : {}),
  };
}

/**
 * The dashboard's `orderBook`, the one the page shows. `undefined` when the
 * dashboard does not answer (the caller falls back); `null` when it answers
 * that there is no active book. Never throws.
 */
export async function fetchDashboardOrderBook(): Promise<FlywheelOrderBookSummary | null | undefined> {
  try {
    const { dashboardFetch } = await import('../dashboard-client/agent-credential.js');
    const response = await dashboardFetch('/api/flywheel/status', { signal: AbortSignal.timeout(DASHBOARD_ORDER_BOOK_TIMEOUT_MS) });
    if (!response.ok) return undefined;
    const body = await response.json() as { orderBook?: unknown };
    if (body.orderBook === null) return null;
    return isOrderBookSummary(body.orderBook) ? body.orderBook : undefined;
  } catch {
    return undefined;
  }
}

function isOrderBookSummary(value: unknown): value is FlywheelOrderBookSummary {
  if (typeof value !== 'object' || value === null) return false;
  const record = value as Record<string, unknown>;
  return typeof record['id'] === 'string'
    && typeof record['name'] === 'string'
    && typeof record['status'] === 'string'
    && typeof record['landed'] === 'number'
    && typeof record['total'] === 'number'
    && (record['startable'] === undefined || (Array.isArray(record['startable']) && record['startable'].every((id) => typeof id === 'string')));
}
