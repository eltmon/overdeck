/**
 * PAN-8314: what an order-book answer says about the prerequisites its items wait for.
 *
 * `prerequisiteTerminal` says whether a prerequisite releases its dependents; `prerequisiteLandings` says how far a
 * merged one is, and which one was taken back. The landing can name branches and pull requests, so it goes on the book
 * before `scopeOrderBookRead` bounds it for the reader.
 */
import type { OrderBook } from '@overdeck/contracts';

import type { BlockerLanding } from '../../../lib/orders/blocker-landing.js';
import { readBlockerLandings, type BlockerLandingSource } from '../../../lib/orders/blocker-landing-source.js';
import type { OrderBookPhaseView } from '../../../lib/orders/phase.js';
import { settleWithin } from '../../../lib/time-limit.js';

export interface PrerequisiteLandings {
  /** By upper-case id, only the prerequisites that have a landing. */
  prerequisiteLandings?: Record<string, BlockerLanding>;
}

/** `source` for a read that must not wait for git: an answer after `limitMs` counts as none now. The next read has it. */
export function landingsWithin(limitMs: number, source: BlockerLandingSource = readBlockerLandings): BlockerLandingSource {
  return (ids) => settleWithin(source(ids), limitMs, () => new Error('the landings take longer')).catch(() => new Map());
}

/** The landing of each prerequisite of `book` that has one. Nothing starts from an archived book, so it has none. */
export async function prerequisiteLandingsOf(book: OrderBook, source: BlockerLandingSource = readBlockerLandings): Promise<Record<string, BlockerLanding>> {
  if (book.status === 'complete') return {};
  const ids = [...new Set(book.items.flatMap((item) => item.prereqs.map((prereq) => prereq.toUpperCase())))];
  return ids.length === 0 ? {} : Object.fromEntries(await source(ids));
}

export async function withPrerequisiteLandings<T extends OrderBook>(book: T, source?: BlockerLandingSource): Promise<T & PrerequisiteLandings> {
  const prerequisiteLandings = await prerequisiteLandingsOf(book, source);
  return Object.keys(prerequisiteLandings).length > 0 ? { ...book, prerequisiteLandings } : book;
}

/** Used only when the book is missing from the list it was derived from (a concurrent write raced the read). */
export function fallbackPhase(book: OrderBook): OrderBookPhaseView {
  return {
    phase: book.status === 'complete' ? 'archived' : book.status === 'draft' ? 'draft' : 'queued',
    queuePosition: null,
    finished: false,
  };
}
