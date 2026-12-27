/**
 * PAN-6396: the full answer to "why is this not running?", in sentences. The
 * facts are the server's (`blockers`, `heldZones`, `line`); this only words
 * them. Pure.
 */
import type { BacklogGroupKey } from '../list/rowStatus';
import { NEXT_IN_LINE, STALLED, UNATTENDED, UNCHECKED, WAITING } from '../list/rowStatus';
import type { BacklogIndex } from './backlogIndex';

export interface WhyInput {
  issueId: string;
  index: BacklogIndex;
  /** The row's group; null for an issue in flight. */
  group: BacklogGroupKey | null;
  /** The lane an issue in flight shows in. */
  lane: string | null;
  bookName: string | null;
  slots: { inUse: number; free: number } | null;
  /** Its number among the Starts next rows. */
  position: number | null;
  wordsFor: (issueId: string) => string | null;
}

const LANE_SENTENCE: Record<string, string> = {
  building: 'It is running. An agent is building it.',
  conversation: 'It is running. A conversation is building it.',
  waiting: 'It was started. Its conversation waits or works on something else. It still holds its code area.',
  review: 'It is running. The review is not finished.',
  ready: 'It is built and approved. It waits to be merged.',
  stalled: 'It was started, but no agent is working on it. It still holds its code area.',
  unattended: 'It was started, but no agent is working on it. It still holds its code area.',
  unchecked: 'It was in progress before the server started. The server has not checked yet whether it still is.',
  parents: 'It is a parent ticket. Its child issues carry the work.',
};

function lineSentence(slots: WhyInput['slots'], position: number | null): string {
  if (slots && slots.free >= (position ?? 1)) return 'Nothing holds it back. It starts when the Flywheel looks again.';
  if (slots && slots.free > 0) return `Nothing holds it back. It is number ${position} to start, and the issues ahead of it take the free agent slots first.`;
  const turn = position === null || position === 1 ? 'the first to start' : `number ${position} to start`;
  return slots
    ? `Nothing holds it back. All ${slots.inUse} agent slots are in use, and it is ${turn} when one opens.`
    : `Nothing holds it back. It is ${turn} when an agent slot opens.`;
}

export function whyNotRunning(input: WhyInput): string[] {
  const { issueId, index, group, bookName, slots, position, wordsFor } = input;
  if (group === null) return [LANE_SENTENCE[input.lane ?? ''] ?? 'It is in progress.'];
  const node = index.node(issueId);
  const facts = node?.state;
  if (facts?.vetoed) return ['You ruled it out. It never starts.'];
  if (index.isEpic(issueId)) return ['An epic is never started. Its child issues are built instead.'];

  const dependencies = index.blockers(issueId);
  const first = [...dependencies].sort((a, b) => Number(isStuck(index, b.issueId)) - Number(isStuck(index, a.issueId)));
  const waits = first.map((entry) => {
    const words = wordsFor(entry.issueId);
    return `${entry.issueId} must land first${entry.viaEpic ? `, because all of ${entry.viaEpic} waits for it` : ''}.${words ? ` It is ${words}.` : ''}`;
  });
  const blockerIds = new Set(dependencies.map((entry) => entry.issueId));
  for (const { zone, holder } of node?.heldZones ?? []) {
    if (blockerIds.has(holder)) continue;
    const words = wordsFor(holder);
    const title = index.zoneTitle(zone);
    waits.push(words === NEXT_IN_LINE
      ? `${holder} is ahead of it in ${title}. Only one issue works in a code area at a time.`
      : `${holder} is ${words === STALLED ? `stalled but still holds ${title}` : words === UNATTENDED ? `without an agent but still holds ${title}`
        : words === WAITING ? `waiting but still holds ${title}`
        : words === UNCHECKED ? `not checked since the restart, and held ${title} before it` : `working in ${title}`}. This one can start when ${holder} lands.`);
  }

  if (group === 'next') return [lineSentence(slots, position)];
  if (group === 'waiting') return waits.length > 0 ? waits : ['It waits for other work.'];
  const reason = facts?.parked ? 'You parked it. It is skipped until you unpark it.'
    : facts?.objection ? 'The planner objected to it and waits for your decision.'
      : group === 'queued' ? (facts?.planned
        ? `It is in the active order book${bookName ? `, ${bookName}` : ''}, and its turn has not come.`
        : `It is in the active order book${bookName ? `, ${bookName}` : ''}, and its plan is not finished.`)
        : group === 'notReleased' ? 'It has a plan, but nobody has released it. It starts by itself only after you release it.'
          : 'It has no plan yet, and an issue without a plan never starts by itself.';
  return waits.length > 0 ? [reason, `After that it still waits: ${waits[0]}`, ...waits.slice(1)] : [reason];
}

function isStuck(index: BacklogIndex, issueId: string): boolean {
  const state = index.node(issueId)?.state;
  return state?.parked === true || state?.vetoed === true;
}

/** "A", "A and B" or "A, B and C". */
export function joinIssues(ids: readonly string[]): string {
  return ids.length <= 1 ? ids[0] ?? '' : `${ids.slice(0, -1).join(', ')} and ${ids[ids.length - 1]}`;
}
