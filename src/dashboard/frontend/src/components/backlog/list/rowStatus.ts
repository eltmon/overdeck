// PAN-6397: the one-line status a backlog row shows on Project Home (and, with
// #6396, on /backlog). Each row gets exactly one status by the first rule that
// matches (PRD pan-6397, section "Status rules"). Pure: no React, no fetch.
//
// This vocabulary sits beside `pickupStatus.ts` and does not replace it
// (PRD D-2, NFR-4): #6396 decides whether /backlog adopts these words.

import type { PickupFacts } from '../pickupStatus';

export type BacklogGroupKey = 'next' | 'queued' | 'waiting' | 'notReleased' | 'needsPlan' | 'held';

export const BACKLOG_GROUPS: ReadonlyArray<{ key: BacklogGroupKey; label: string }> = [
  { key: 'next', label: 'Starts next' },
  { key: 'queued', label: 'Queued' },
  { key: 'waiting', label: 'Waiting' },
  { key: 'notReleased', label: 'Not released' },
  { key: 'needsPlan', label: 'Needs a plan' },
  { key: 'held', label: 'Held' },
];

export type RowTone = 'live' | 'need' | 'stuck' | 'done' | 'wait';
export type RowAction = 'start' | 'plan' | 'unpark' | 'decide';

export interface RowStatus { tone: RowTone; headline: string; rest: string; action?: RowAction }

/** PRD pan-6393 section 7 WaitReason; #6395 supplies it. */
export type BacklogWaitReason =
  | { kind: 'blocked-by'; blockers: string[] }
  | { kind: 'zone-busy'; zone: string; holder: string }
  | { kind: 'no-slot' };

export interface BacklogStatusInput {
  facts: PickupFacts;
  autoPickupBacklog: boolean;
  /** Non-null when the issue is in the active order book. */
  activeBookName: string | null;
  wait?: BacklogWaitReason | null;
}

type Result = { group: BacklogGroupKey; status: RowStatus };

function waitingStatus(wait: BacklogWaitReason): RowStatus {
  switch (wait.kind) {
    case 'blocked-by':
      return { tone: 'wait', headline: `Waiting for ${wait.blockers[0] ?? 'another issue'}`, rest: '' };
    case 'zone-busy':
      return { tone: 'wait', headline: 'Waiting', rest: `: ${wait.holder} is working in ${wait.zone}` };
    case 'no-slot':
      return { tone: 'wait', headline: 'Waiting', rest: ' for a free agent slot' };
  }
}

/**
 * The status of one backlog row. First match wins. `position` is the row's
 * 1-based place among the Starts next rows in pickup order (default 1).
 */
export function backlogRowStatus(input: BacklogStatusInput, position = 1): Result {
  const { facts, autoPickupBacklog, activeBookName, wait } = input;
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
    return { group: 'waiting', status: waitingStatus(wait) };
  }
  const rest = position === 1 ? ': first in line' : `: number ${position} in line`;
  return { group: 'next', status: { tone: 'wait', headline: 'Starts next', rest } };
}
