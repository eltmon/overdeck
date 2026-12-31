/**
 * One status per order-book issue row (PAN-5597 WI-6): the word of the issue,
 * as every list shows it (PAN-8028), and the one reason it is waiting.
 *
 * Pure: the caller builds the book context once (`orderBookContext`) and asks
 * for each item's status. The waiting reasons come from the same dispatch
 * eligibility rules the server applies (`evaluateOrderDispatchEligibility`).
 */
import { ISSUE_WORDS, type OrderBookItem } from '@overdeck/contracts';

import { blockerWord } from '../../../../../lib/orders/blocker-landing.js';
import { countBookWork, type BookWork } from '../../../../../lib/orders/book-work.js';
import { evaluateOrderDispatchEligibility, type OrderReleaseState } from '../../../../../lib/orders/eligibility.js';
import { IN_FLIGHT_STATES } from '../../lib/pipeline-state';
import type { DerivedIssueState } from '../../types';
import type { WordsOf } from '../issue-times/useWordsOf';
import type { BookListRow, OrderBookProgressItemView, OrderBookView } from './types';

export type ItemStatusTone = 'success' | 'warning' | 'info' | 'neutral';
export type ItemStatusKind = 'abandoned' | 'landed' | 'parked' | 'review' | 'working' | 'waiting' | 'ready';

export interface ItemStatus {
  kind: ItemStatusKind;
  /** The word of the issue. */
  label: string;
  /** Why it does not run, or what the word does not say. */
  reason?: string;
  tone: ItemStatusTone;
}

type ProgressItem = Required<Pick<OrderBookProgressItemView, 'issue' | 'closed' | 'parked' | 'terminal'>> & {
  lane: OrderBookItem['lane'];
  order: number;
  merged?: true;
  abandoned?: true;
};

/** Facts about the whole book that every row's status reads. Build once per render. */
export interface OrderBookContext {
  book: OrderBookView;
  /** Derived issue state by upper-case issue id. */
  derived: ReadonlyMap<string, DerivedIssueState>;
  /** Upper-case ids of this book's issues that occupy a pipeline slot. */
  inFlight: ReadonlySet<string>;
  prerequisiteTerminal: ReadonlyMap<string, boolean>;
  /** PAN-6944: cached release evidence by `releasePrereqKey`. */
  releaseStates: ReadonlyMap<string, OrderReleaseState>;
  progressItems: ProgressItem[];
  flywheelRunning: boolean;
  wordsOf: WordsOf;
}

export function orderBookContext(
  book: OrderBookView,
  derivedById: Readonly<Record<string, DerivedIssueState>>,
  flywheelRunning: boolean,
  wordsOf: WordsOf,
): OrderBookContext {
  const derived = new Map(Object.values(derivedById).map((entry) => [entry.issueId.toUpperCase(), entry]));
  const inFlight = new Set(
    book.items
      .map((item) => derived.get(item.issue.toUpperCase()))
      .filter((entry): entry is DerivedIssueState => !!entry && IN_FLIGHT_STATES.has(entry.state))
      .map((entry) => entry.issueId.toUpperCase()),
  );
  const progressItems = book.items.map((item) => {
    const value = book.progress.items?.find((entry) => entry.issue.toUpperCase() === item.issue.toUpperCase());
    return {
      issue: item.issue,
      lane: item.lane,
      order: item.order,
      closed: value?.closed ?? false,
      parked: value?.parked ?? false,
      terminal: value?.terminal ?? false,
      ...(value?.merged ? { merged: true as const } : {}),
      ...(value?.abandoned ? { abandoned: true as const } : {}),
    };
  });
  return {
    book,
    derived,
    inFlight,
    prerequisiteTerminal: new Map(Object.entries(book.prerequisiteTerminal ?? {}).map(([issue, terminal]) => [issue.toUpperCase(), terminal])),
    releaseStates: new Map(Object.entries(book.releaseStates ?? {})),
    progressItems,
    flywheelRunning,
    wordsOf,
  };
}

function progressItemFor(context: OrderBookContext, issue: string): ProgressItem | undefined {
  return context.progressItems.find((entry) => entry.issue.toUpperCase() === issue.toUpperCase());
}

/** Prerequisites that neither this book's progress (terminal or merged) nor the server's prerequisite facts call met. */
export function unmetPrerequisites(context: OrderBookContext, item: OrderBookItem): string[] {
  return item.prereqs
    .map((prereq) => prereq.toUpperCase())
    .filter((prereq) => {
      const own = progressItemFor(context, prereq);
      if (own?.terminal || own?.merged) return false;
      return context.prerequisiteTerminal.get(prereq) !== true;
    });
}

/**
 * Each of `prereqs` with the word of its landing (PAN-8314), or with what `labelOf` says of one that is not merged. The
 * status and the row notes both use it, so they agree.
 */
export function prerequisiteLabels(context: OrderBookContext, prereqs: readonly string[], labelOf: (prereq: string) => string = (prereq) => prereq): string[] {
  return prereqs.map((prereq) => {
    const word = blockerWord(context.book.prerequisiteLandings?.[prereq]);
    return word ? `${prereq} (${word})` : labelOf(prereq);
  });
}

/** The prerequisites whose merge was taken back, for an item that started before that. */
export function takenBackPrerequisites(context: OrderBookContext, item: OrderBookItem): string[] {
  return item.prereqs.map((prereq) => prereq.toUpperCase()).filter((prereq) => context.book.prerequisiteLandings?.[prereq]?.state === 'taken-back');
}

/** What is left to do in a book, counted from live state, so every number on the page agrees with its rows. */
export function bookWorkOf(book: Pick<BookListRow, 'items' | 'progress'>, derivedById: Readonly<Record<string, DerivedIssueState>>): BookWork {
  const progress = new Map(book.progress?.items?.map((entry) => [entry.issue.toUpperCase(), entry]));
  return countBookWork(
    book.items.map((item) => progress.get(item.issue.toUpperCase()) ?? { issue: item.issue }),
    (issue) => (derivedById[issue] ?? derivedById[issue.toUpperCase()])?.state,
  );
}

/** An item is landed when its tracker issue is closed with its work done, or its derived state says so. */
export function isLanded(context: OrderBookContext, item: OrderBookItem): boolean {
  const progress = progressItemFor(context, item.issue);
  if (progress?.abandoned) return false;
  const state = context.derived.get(item.issue.toUpperCase())?.state;
  return progress?.closed === true || state === 'merged' || state === 'closed';
}

export const RE_CHECK_FIRST = 'PRD needs a re-check first';

export function itemStatus(context: OrderBookContext, item: OrderBookItem): ItemStatus {
  const { book } = context;
  const progress = progressItemFor(context, item.issue);
  const state = context.derived.get(item.issue.toUpperCase())?.state;

  // The book knows more than nothing about an issue that the dashboard has no state of.
  const label = context.wordsOf(item.issue, progress?.closed ? 'closed' : progress?.merged ? 'merged' : progress?.parked ? 'parked' : 'backlog').text;
  const waiting = (reason?: string): ItemStatus => ({ kind: 'waiting', label, ...(reason ? { reason } : {}), tone: 'neutral' });

  // First: the derived state of such an issue is `closed`, which would read as landed.
  if (progress?.abandoned) return { kind: 'abandoned', label, reason: 'not done', tone: 'warning' };
  if (isLanded(context, item)) return { kind: 'landed', label, tone: 'success' };
  if (progress?.parked) return { kind: 'parked', label, ...(label === ISSUE_WORDS.parked ? {} : { reason: 'parked' }), tone: 'neutral' };
  if (state === 'in-review' || state === 'changes-requested' || state === 'ready') {
    return { kind: 'review', label, tone: 'warning' };
  }
  if (state === 'working') return { kind: 'working', label, tone: 'info' };
  if (book.phase === 'draft') return waiting('Not queued yet');
  if (book.phase === 'queued') return waiting('Book is not active yet');
  if (book.phase === 'archived') return waiting();

  const eligibility = evaluateOrderDispatchEligibility({
    book,
    progress: {
      bookId: book.id,
      total: book.progress.total,
      landed: book.progress.landed,
      drained: book.progress.drained,
      items: context.progressItems,
    },
    issueId: item.issue,
    inFlightIssues: context.inFlight,
    prerequisiteTerminal: context.prerequisiteTerminal,
    releaseStates: context.releaseStates,
  });
  const unmet = (key: string) => eligibility.conditions.some((condition) => condition.key === key && !condition.met);

  if (unmet('pickup-posture')) return waiting('Pickup paused');
  if (unmet('prerequisites')) {
    const ids = prerequisiteLabels(context, unmetPrerequisites(context, item));
    return waiting(`Waiting for ${(ids.length > 0 ? ids : item.prereqs.map((prereq) => prereq.toUpperCase())).join(', ')}`);
  }
  const release = eligibility.conditions.find((condition) => condition.key === 'release-prerequisites' && !condition.met);
  if (release) return waiting(release.detail);
  if (unmet('prd-reverified')) return waiting(RE_CHECK_FIRST);
  if (unmet('lane-slot')) {
    if (item.lane === 'B') return waiting('Waiting its turn');
    const running = book.items.filter((candidate) =>
      candidate.lane === 'A'
      && candidate.issue.toUpperCase() !== item.issue.toUpperCase()
      && context.inFlight.has(candidate.issue.toUpperCase())).length;
    return waiting(`Waiting for a free slot (${running} of ${book.settings.laneAConcurrency} running)`);
  }
  if (context.flywheelRunning) return { kind: 'ready', label, reason: 'Starts next', tone: 'neutral' };
  return { kind: 'ready', label, reason: 'Ready, Flywheel is stopped', tone: 'neutral' };
}
