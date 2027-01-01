/**
 * PAN-6396: the full answer to "why is this not running?", in sentences. The
 * facts are the server's (`blockers`, `heldZones`, `line`); this only words
 * them. Pure.
 */
import { blockerWord } from '../../../../../../lib/orders/blocker-landing.js';
import type { BacklogGroupKey } from '../list/rowStatus';
import type { IssueStateWords } from '../../../lib/issueStateWords';
import type { SequenceNode } from '../sequence';
import type { BacklogIndex } from './backlogIndex';

export interface WhyInput {
  issueId: string;
  index: BacklogIndex;
  /** The row's group; null for an issue in flight. */
  group: BacklogGroupKey | null;
  /** The words of the issue. They are the answer for one in flight. */
  words: Pick<IssueStateWords, 'headline' | 'sentence'>;
  bookName: string | null;
  slots: { inUse: number; free: number } | null;
  /** Its number among the Starts next rows. */
  position: number | null;
  /** The word of another issue; null when not known. */
  wordsFor: (issueId: string) => string | null;
}

function lineSentence(slots: WhyInput['slots'], position: number | null): string {
  if (slots && slots.free >= (position ?? 1)) return 'Nothing holds it back. It starts when the Flywheel looks again.';
  if (slots && slots.free > 0) return `Nothing holds it back. It is number ${position} to start, and the issues ahead of it take the free agent slots first.`;
  const turn = position === null || position === 1 ? 'the first to start' : `number ${position} to start`;
  return slots
    ? `Nothing holds it back. All ${slots.inUse} agent slots are in use, and it is ${turn} when one opens.`
    : `Nothing holds it back. It is ${turn} when an agent slot opens.`;
}

/** PAN-8314: the work before it that is gone from main. An issue that started goes on. */
export function takenBackNotes(node: Pick<SequenceNode, 'takenBack'> | undefined): string[] {
  return (node?.takenBack ?? []).map((id) => `${id}, which came before it, was taken back.`);
}

export function whyNotRunning(input: WhyInput): string[] {
  const node = input.index.node(input.issueId);
  // A blocker it still waits for has "taken back" as its word already.
  const said = input.group === null ? [] : node?.blockers ?? [];
  return [...reasonsOf(input, node), ...takenBackNotes({ takenBack: node?.takenBack?.filter((id) => !said.includes(id)) })];
}

function reasonsOf(input: WhyInput, node: SequenceNode | undefined): string[] {
  const { issueId, index, group, bookName, slots, position, wordsFor } = input;
  if (group === null) return [`${input.words.headline}.`, input.words.sentence];
  const facts = node?.state;
  if (facts?.vetoed) return ['You ruled it out. It never starts.'];
  if (index.isEpic(issueId)) return ['An epic is never started. Its child issues are built instead.'];

  const dependencies = index.blockers(issueId);
  const first = [...dependencies].sort((a, b) => Number(isStuck(index, b.issueId)) - Number(isStuck(index, a.issueId)));
  const named = (id: string) => {
    const word = (isStuck(index, id) ? null : blockerWord(node?.landings?.[id])) ?? wordsFor(id);
    return word ? `${id} (${word})` : id;
  };
  const waits = first.map((entry) => `${named(entry.issueId)} must land first${entry.viaEpic ? `, because all of ${entry.viaEpic} waits for it` : ''}.`);
  const blockerIds = new Set(dependencies.map((entry) => entry.issueId));
  for (const { zone, holder } of node?.heldZones ?? []) {
    if (blockerIds.has(holder)) continue;
    waits.push(`${named(holder)} comes first in ${index.zoneTitle(zone)}. Only one issue works in a code area at a time.`);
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
