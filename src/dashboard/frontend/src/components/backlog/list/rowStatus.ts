// PAN-6397: the one-line status a backlog row shows on Project Home (and, with
// #6396, on /backlog). The row shows the word of the issue, as every list does
// (PAN-8028), and after it why the issue does not start. The first rule that
// matches gives that reason (PRD pan-6397, section "Status rules"). Pure.
//
// This vocabulary sits beside `pickupStatus.ts` (the issue view's words) and
// does not replace it. /backlog shows these words too (PAN-6396).

import { blockerWord } from '../../../../../../lib/orders/blocker-landing.js';
import type { PickupFacts } from '../pickupStatus';
import type { SequenceWait } from '../sequence';
import type { IssueStateWords } from '../../../lib/issueStateWords';

export type BacklogGroupKey = 'next' | 'queued' | 'waiting' | 'notReleased' | 'needsPlan' | 'held';

export const BACKLOG_GROUPS: ReadonlyArray<{ key: BacklogGroupKey; label: string }> = [
  { key: 'next', label: 'Starts next' },
  { key: 'waiting', label: 'Waiting' },
  { key: 'queued', label: 'Queued' },
  { key: 'notReleased', label: 'Not released' },
  { key: 'needsPlan', label: 'Needs a plan' },
  { key: 'held', label: 'Held' },
];

export type RowTone = 'live' | 'need' | 'stuck' | 'done' | 'wait';
export type RowAction = 'start' | 'plan' | 'unpark' | 'decide';

export interface RowStatus {
  tone: RowTone;
  headline: string;
  /** The rest of the sentence, always complete: the label and the tooltip read it. */
  rest: string;
  action?: RowAction;
  /** PAN-7562: `rest` is ": " and this link's text; the row then draws the link. */
  link?: { text: string; href: string };
  /** `rest` names another issue that must land first. */
  waits?: true;
  /** PAN-7647: since when the headline holds, when that is not the begin of the present step; null: not known. */
  since?: number | null;
}

/** Nothing says yet in which state the issue is. */
export const UNKNOWN_STATUS: RowStatus = { tone: 'wait', headline: 'Open', rest: '' };

/**
 * Why an issue waits (the server's `NodePickupDetails.wait`). `no-slot` is not
 * here: an issue that only waits for a free agent slot stays in Starts next
 * with its number in line (approved with the PAN-6396 mockup).
 */
export type BacklogWaitReason = SequenceWait;

export interface BacklogStatusInput {
  facts: PickupFacts;
  /** The words of the issue. */
  words: Pick<IssueStateWords, 'text' | 'since'>;
  autoPickupBacklog: boolean;
  /** Non-null when the issue is in the active order book. */
  activeBookName: string | null;
  wait?: BacklogWaitReason | null;
  /** The active book's own lane or prereq rule holds it back (verdict `book-held`). */
  bookHeld?: boolean;
  /** The word of another issue, for example "In review"; null when not known. */
  wordsFor?: (issueId: string) => string | null;
}

type Result = { group: BacklogGroupKey; status: RowStatus };

/** Who holds the issue back, and the word of that issue. */
function waitReason(wait: BacklogWaitReason, wordsFor: (issueId: string) => string | null): string {
  if (wait.kind === 'zone-busy') {
    const word = wordsFor(wait.holder);
    return `${wait.holder} comes first in ${wait.zoneTitle}${word ? ` (${word})` : ''}`;
  }
  // A parked or ruled-out blocker is named first: only the operator can move it.
  const stuck = wait.stalled?.[0];
  const first = stuck?.issue ?? wait.blockers[0] ?? 'another issue';
  const word = stuck?.state === 'vetoed' ? 'ruled out' : (stuck ? null : blockerWord(wait.landings?.[first])) ?? wordsFor(first);
  const more = wait.blockers.length > 1 ? `, and ${wait.blockers.length - 1} more` : '';
  return `waits for ${first}${word ? ` (${word})` : ''}${more}`;
}

/**
 * The status of one backlog row. First match wins. `position` is the row's
 * 1-based place among the Starts next rows in pickup order (default 1).
 */
export function backlogRowStatus(input: BacklogStatusInput, position = 1): Result {
  const { facts, words, autoPickupBacklog, activeBookName, wait, bookHeld = false, wordsFor = () => null } = input;
  const inActiveBook = activeBookName !== null;
  const result = (group: BacklogGroupKey, reason: string, more: Partial<RowStatus> = {}): Result => ({
    group,
    status: { tone: 'wait', headline: words.text, rest: `: ${reason}`, ...(words.since === undefined ? {} : { since: words.since }), ...more },
  });

  if (facts.vetoed) return result('held', 'ruled out by hand');
  if (facts.parked) return result('held', 'skipped until you unpark it', { action: 'unpark' });
  if (facts.objection) return result('held', 'the planner objected, you decide', { tone: 'need', action: 'decide' });
  if (facts.epic) return result('held', 'an epic, its child issues are built instead');
  if (inActiveBook && !(facts.planned && facts.ready)) return result('queued', `in order book ${activeBookName}`);
  if (!facts.planned) return result('needsPlan', 'nobody has planned it yet', { action: 'plan' });
  if (!facts.ready || !(facts.released || autoPickupBacklog || inActiveBook)) {
    return result('notReleased', 'not released, nobody has told it to start', { tone: 'need', action: 'start' });
  }
  if (wait) return result('waiting', waitReason(wait, wordsFor), { waits: true, ...(wait.kind === 'blocked-by' && wait.stalled?.length ? { tone: 'need' } : {}) });
  if (inActiveBook && bookHeld) return result('queued', `its turn in order book ${activeBookName} has not come`);
  return result('next', position === 1 ? 'first in line' : `number ${position} in line`);
}
