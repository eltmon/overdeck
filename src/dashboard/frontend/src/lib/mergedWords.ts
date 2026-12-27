/**
 * PAN-7452: what a merged, open issue says about itself. `issueStateWords` gives
 * these words to every surface.
 *
 * Overdeck closes most merged issues by itself, so the words name what happens
 * next: when the issue closes, what holds it, or that a person has to close it.
 */
import type { DerivedCloseOut } from '@overdeck/contracts';
import { formatSpan } from './issueTimes';

export interface MergedWords {
  /** "Merged", or that and `next`. */
  text: string;
  /** Null while it is not known. */
  next: string | null;
  /** The hover text, and the next step on the issue page. */
  title: string;
  needsYou: boolean;
}

/** Overdeck looks every 5 minutes. When the time is this long ago, something keeps it from closing the issue. */
const OVERDUE_MS = 15 * 60_000;

function isOverdue(closeOut: DerivedCloseOut, now: number): boolean {
  return closeOut.status === 'scheduled' && !(Date.parse(closeOut.closesAt ?? '') >= now - OVERDUE_MS);
}

/** Whether Overdeck is going to close the issue, now or after what holds it is over. */
export function closesByItself(closeOut: DerivedCloseOut | undefined, now = Date.now()): boolean {
  if (!closeOut || closeOut.status === 'manual' || isOverdue(closeOut, now)) return false;
  return closeOut.needsYou !== true;
}

/** "in 39 min", "in 3h 7m", or "soon". Whole minutes, rounded up. */
function closingTime(closesAt: string, now: number): string {
  const minutes = Math.ceil((Date.parse(closesAt) - now) / 60_000);
  if (minutes <= 0) return 'soon';
  return minutes < 60 ? `in ${minutes} min` : `in ${formatSpan(minutes * 60_000)}`;
}

/** The details as whole sentences, with one more after them. */
function sentences(details: string | undefined, last: string): string {
  if (!details) return last;
  return `${details}${/[.!?]$/.test(details) ? '' : '.'} ${last}`;
}

/** `live`: the running Overdeck has the change, after a wait for its restart. */
export function mergedWords(closeOut: DerivedCloseOut | undefined, now = Date.now(), live = false): MergedWords {
  const words = (next: string, title: string, needsYou = false, first = 'Merged'): MergedWords => ({ text: `${first}, ${next}`, next, title, needsYou });
  if (closeOut && !isOverdue(closeOut, now)) {
    switch (closeOut.status) {
      case 'not-live':
        return words('waits for a restart', 'The running Overdeck does not have this change yet. After it does, the issue closes by itself.');
      case 'scheduled':
        return words(`closes by itself ${closingTime(closeOut.closesAt!, now)}`, 'Nothing to do. Overdeck looks every 5 minutes, so it can be a few minutes later.', false, live ? 'Live' : 'Merged');
      case 'held':
        return words(`not closed: ${closeOut.reason}`, sentences(closeOut.details, 'Overdeck looks again by itself.'), closeOut.needsYou === true);
      case 'manual':
        return words('close it yourself', sentences(closeOut.details, 'Use Close out in the Actions menu.'));
    }
  }
  return { text: 'Merged', next: null, title: 'Merged. It is not known yet when the issue closes.', needsYou: false };
}
