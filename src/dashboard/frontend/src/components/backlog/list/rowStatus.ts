// PAN-6397: the one-line status a backlog row shows on Project Home (and, with
// #6396, on /backlog). Each row gets exactly one status by the first rule that
// matches (PRD pan-6397, section "Status rules"). Pure: no React, no fetch.
//
// This vocabulary sits beside `pickupStatus.ts` (the issue view's words) and
// does not replace it. /backlog shows these words too (PAN-6396).

import type { PickupFacts } from '../pickupStatus';
import type { SequenceWait } from '../sequence';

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
  /** PAN-7647: since when the headline holds, when that is not the begin of the present step; null: not known. */
  since?: number | null;
}

/**
 * Why an issue waits (the server's `NodePickupDetails.wait`). `no-slot` is not
 * here: an issue that only waits for a free agent slot stays in Starts next
 * with its number in line (approved with the PAN-6396 mockup).
 */
export type BacklogWaitReason = SequenceWait;

export interface BacklogStatusInput {
  facts: PickupFacts;
  autoPickupBacklog: boolean;
  /** Non-null when the issue is in the active order book. */
  activeBookName: string | null;
  wait?: BacklogWaitReason | null;
  /** The active book's own lane or prereq rule holds it back (verdict `book-held`). */
  bookHeld?: boolean;
  /** Where another issue stands, for example "being built now"; null when not known. */
  wordsFor?: (issueId: string) => string | null;
}

type Result = { group: BacklogGroupKey; status: RowStatus };

/** The wait in one line: who holds the issue back, and where that issue stands. */
function waitingStatus(wait: BacklogWaitReason, wordsFor: (issueId: string) => string | null): RowStatus {
  if (wait.kind === 'zone-busy') {
    const words = wordsFor(wait.holder);
    const rest = words === NEXT_IN_LINE ? `: ${wait.holder} goes first in ${wait.zoneTitle}`
      : words === STALLED ? `: ${wait.holder} holds ${wait.zoneTitle}, stalled`
      : words === UNATTENDED ? `: ${wait.holder} holds ${wait.zoneTitle}, no agent`
      : words === WAITING ? `: ${wait.holder} holds ${wait.zoneTitle}, waiting`
      : words === UNCHECKED ? `: ${wait.holder} held ${wait.zoneTitle}, not checked yet`
        : `: ${wait.holder} is working in ${wait.zoneTitle}`;
    return { tone: 'wait', headline: 'Waiting', rest };
  }
  // A parked or ruled-out blocker is named first: only the operator can move it.
  const stuck = wait.stalled?.[0];
  const first = stuck?.issue ?? wait.blockers[0] ?? 'another issue';
  const words = stuck ? (stuck.state === 'parked' ? 'parked' : 'ruled out') : wordsFor(first);
  const more = wait.blockers.length > 1 ? `, and ${wait.blockers.length - 1} more` : '';
  return { tone: stuck ? 'need' : 'wait', headline: `Waiting for ${first}`, rest: words ? `: ${words}${more}` : more };
}

export const NEXT_IN_LINE = 'next in line';
export const STALLED = 'stalled';
/** PAN-7251: from the list before the server's start; nobody knows yet whether it still goes on. */
export const UNCHECKED = 'not checked since the restart';
/** PAN-7280: started, still under Building, and nobody works on it. */
export const UNATTENDED = 'started, but no agent works on it';
/** PAN-7562: a conversation started it, and is idle, asks something, or works on another issue. */
export const WAITING = 'started, its conversation is waiting';

/**
 * The status of one backlog row. First match wins. `position` is the row's
 * 1-based place among the Starts next rows in pickup order (default 1).
 */
export function backlogRowStatus(input: BacklogStatusInput, position = 1): Result {
  const { facts, autoPickupBacklog, activeBookName, wait, bookHeld = false, wordsFor = () => null } = input;
  const inActiveBook = activeBookName !== null;

  if (facts.vetoed) {
    return { group: 'held', status: { tone: 'wait', headline: 'Never start', rest: ': ruled out by hand' } };
  }
  if (facts.parked) {
    return { group: 'held', status: { tone: 'wait', headline: 'Parked', rest: ': skipped until you unpark it', action: 'unpark' } };
  }
  if (facts.objection) {
    return { group: 'held', status: { tone: 'need', headline: 'Your decision', rest: ': the planner objected to it', action: 'decide' } };
  }
  if (facts.epic) {
    return { group: 'held', status: { tone: 'wait', headline: 'Epic', rest: ': its child issues are built instead' } };
  }
  if (inActiveBook && !(facts.planned && facts.ready)) {
    return { group: 'queued', status: { tone: 'wait', headline: 'Queued', rest: `: in order book ${activeBookName}` } };
  }
  if (!facts.planned) {
    return { group: 'needsPlan', status: { tone: 'wait', headline: 'Needs a plan', rest: ': nobody has planned it yet', action: 'plan' } };
  }
  if (!facts.ready || !(facts.released || autoPickupBacklog || inActiveBook)) {
    return { group: 'notReleased', status: { tone: 'need', headline: 'Not released', rest: ': nobody has told it to start', action: 'start' } };
  }
  if (wait) {
    return { group: 'waiting', status: waitingStatus(wait, wordsFor) };
  }
  if (inActiveBook && bookHeld) {
    return { group: 'queued', status: { tone: 'wait', headline: 'Queued', rest: `: its turn in order book ${activeBookName} has not come` } };
  }
  const rest = position === 1 ? ': first in line' : `: number ${position} in line`;
  return { group: 'next', status: { tone: 'wait', headline: 'Starts next', rest } };
}
