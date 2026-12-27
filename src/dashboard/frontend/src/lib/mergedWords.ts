/**
 * PAN-7452: what a merged, open issue says about itself. The project tree, the
 * Pipeline page and the issue header all take their words from here.
 *
 * Overdeck closes most merged issues by itself, so the words name what happens
 * next: when the issue closes, what holds it, or that a person has to close it.
 */
import type { DerivedCloseOut } from '@overdeck/contracts';

export interface MergedWords {
  /** "Merged", or "Merged · " and `next`. */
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

/** "17:44", or "on Dec 28 at 09:10" when that is another day. */
function closingTime(closesAt: string, now: number): string {
  const at = new Date(closesAt);
  const time = at.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  if (at.toDateString() === new Date(now).toDateString()) return `at ${time}`;
  return `on ${at.toLocaleDateString('en-US', { month: 'short', day: 'numeric' })} at ${time}`;
}

/** The details as whole sentences, with one more after them. */
function sentences(details: string | undefined, last: string): string {
  if (!details) return last;
  return `${details}${/[.!?]$/.test(details) ? '' : '.'} ${last}`;
}

export function mergedWords(closeOut: DerivedCloseOut | undefined, now = Date.now()): MergedWords {
  const words = (next: string, title: string, needsYou = false): MergedWords => ({ text: `Merged · ${next}`, next, title, needsYou });
  if (closeOut && !isOverdue(closeOut, now)) {
    switch (closeOut.status) {
      case 'not-live':
        return words('live after the next restart', 'The running Overdeck does not have this change yet. After it does, the issue closes by itself.');
      case 'scheduled':
        return words(`closes by itself ${closingTime(closeOut.closesAt!, now)}`, 'Nothing to do. Overdeck looks every 5 minutes, so it can be a few minutes later.');
      case 'held':
        return words(`not closed: ${closeOut.reason}`, sentences(closeOut.details, 'Overdeck looks again by itself.'), closeOut.needsYou === true);
      case 'manual':
        return words('close it yourself', sentences(closeOut.details, 'Use Close out in the Actions menu.'));
    }
  }
  return { text: 'Merged', next: null, title: 'Merged. It is not known yet when the issue closes.', needsYou: false };
}
