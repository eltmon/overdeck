/**
 * What is left to do in an order book, and the sentence that says it (PAN-7627).
 *
 * The page, the book list and the server count with this one rule. Pure: it imports only the
 * landed rule from `startable.ts`, because the frontend imports it too.
 */
import { isOrderItemLanded } from './startable.js';

export interface BookWork {
  total: number;
  landed: number;
  parked: number;
  /** Closed without its work being done. */
  abandoned: number;
  /** Still to do: none of the above. */
  remaining: number;
}

export interface BookWorkItem {
  issue: string;
  closed?: boolean;
  parked?: boolean;
  abandoned?: boolean;
}

/** Counts each item once. `abandoned` comes first: such an issue is closed too, so it would read as landed. */
export function countBookWork(
  items: readonly BookWorkItem[],
  stateOf: (issue: string) => string | undefined,
): BookWork {
  const work: BookWork = { total: items.length, landed: 0, parked: 0, abandoned: 0, remaining: 0 };
  for (const item of items) {
    if (item.abandoned) work.abandoned += 1;
    else if (isOrderItemLanded(item.closed, stateOf(item.issue))) work.landed += 1;
    else if (item.parked) work.parked += 1;
    else work.remaining += 1;
  }
  return work;
}

/** What the server adds to every book it answers with: the counts and the sentence. */
export type BookWorkView = BookWork & { sentence: string | null };

export function bookWorkView(
  items: readonly BookWorkItem[],
  states: ReadonlyMap<string, { state: string }>,
): BookWorkView {
  const work = countBookWork(items, (issue) => states.get(issue.toUpperCase())?.state);
  return { ...work, sentence: bookWorkSentence(work) };
}

/** Null for an empty book, which has nothing to say yet. */
export function bookWorkSentence(work: BookWork): string | null {
  if (work.total === 0) return null;
  if (work.remaining > 0) return `${work.remaining} of ${work.total} still to do.`;
  if (work.landed < work.total) return `${work.landed} of ${work.total} landed. Nothing left to start.`;
  return work.total === 1
    ? 'The only issue landed. Nothing left to start.'
    : `All ${work.total} landed. Nothing left to start.`;
}
