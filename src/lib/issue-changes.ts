/**
 * PAN-7496: which issues of a repository changed since a moment, from the
 * answers the pipeline membership gets anyway (`pipeline-membership-batch.ts`).
 *
 * Each answer names every issue that changed at or after its `since`. Answers
 * that follow each other without a gap make one stretch of time, and only
 * inside it is anything known. A gap, or a moment before the stretch, is "not
 * known" and never "nothing changed".
 *
 * The stretch is kept over a restart, for as long as answers are kept. The first
 * question after a start asks for the changes since the last one, so it goes on.
 *
 * For showing and ordering issues only. What closes, merges or deletes asks
 * GitHub for its one issue.
 */
import { KEPT_MAX_AGE_MS, type KeptAnswers } from './kept-answers.js';

export type IssueState = 'open' | 'closed';

interface ChangesAnswer {
  /** Taken before the request left (ms). */
  readAt: number;
  /** Changes at or after this; null when `issues` are all open ones. */
  since: number | null;
  issues: ReadonlyArray<{ number: number; state: IssueState }>;
  labelled?: ReadonlyArray<{ number: number; state: IssueState }> | undefined;
  /** The repository's mark when the question left. */
  mark: string | undefined;
}

export interface IssueChanges {
  /** Every issue that changed since then is in `states`. Without it only `allOpen` is known. */
  complete: boolean;
  /** The changed issues as they are now; it can name one that did not change. */
  states: ReadonlyMap<number, IssueState>;
  /** All open issues, when a list of them came since then: an issue that is not among them is not open. */
  allOpen: ReadonlySet<number> | null;
  /** Until when (ms), and under which mark of the repository, the changes are known. */
  until: number;
  mark: string | undefined;
}

interface Stretch {
  from: number;
  until: number;
  mark: string | undefined;
  /** The state, and the `readAt` of the answer that named it last. */
  states: Map<number, { state: IssueState; at: number }>;
  allOpen: { numbers: Set<number>; at: number } | null;
}

const stretches = new Map<string, Stretch>();
const listeners = new Set<() => void>();
const keyOf = (repository: string): string => repository.toLowerCase();

interface SavedStretch { from: number; until: number; mark?: string; states: Array<[number, IssueState, number]> }
let kept: Pick<KeptAnswers<unknown>, 'get' | 'set'> | null = null;
const keptKey = (key: string): string => `changes:${key}`;

/** Only the process that gathers the pipeline calls this. Without a store the changes are known since its start. */
export function keepIssueChanges(store: typeof kept): void {
  kept = store;
  stretches.clear();
}

function stretchOf(key: string): Stretch | undefined {
  const known = stretches.get(key);
  if (known) return known;
  const saved = kept?.get(keptKey(key), 'changes')?.value as SavedStretch | undefined;
  if (!saved) return undefined;
  const stretch: Stretch = { from: saved.from, until: saved.until, mark: saved.mark, allOpen: null, states: new Map(saved.states.map(([number, state, at]) => [number, { state, at }])) };
  stretches.set(key, stretch);
  return stretch;
}

/** Nothing that is kept is older, so no question goes back further. */
function save(key: string, stretch: Stretch): void {
  const oldest = Date.now() - KEPT_MAX_AGE_MS;
  if (stretch.from < oldest) {
    stretch.from = oldest;
    for (const [number, { at }] of stretch.states) if (at < oldest) stretch.states.delete(number);
  }
  const { from, until, mark, states } = stretch;
  kept?.set(keptKey(key), 'changes', { from, until, ...(mark === undefined ? {} : { mark }), states: [...states].map(([number, { state, at }]) => [number, state, at]) } satisfies SavedStretch);
}

export function noteIssueChanges(repository: string, { readAt, since, issues, labelled, mark }: ChangesAnswer): void {
  const key = keyOf(repository);
  const last = stretchOf(key);
  // An answer that was overtaken says nothing new, and its states are the older ones.
  if (last && readAt < last.until) return;
  const follows = last !== undefined && (since === null || since <= last.until);
  const stretch: Stretch = follows ? last : { from: since ?? readAt, until: readAt, mark, states: new Map(), allOpen: null };
  for (const { number, state } of [...labelled ?? [], ...issues]) stretch.states.set(number, { state, at: readAt });
  if (since === null) stretch.allOpen = { numbers: new Set(issues.map(({ number }) => number)), at: readAt };
  else if (stretch.allOpen) {
    for (const { number, state } of issues) stretch.allOpen.numbers[state === 'open' ? 'add' : 'delete'](number);
  }
  stretch.until = readAt;
  stretch.mark = mark;
  stretches.set(key, stretch);
  save(key, stretch);
  for (const listener of [...listeners]) listener();
}

/** Called after each answer that says what changed. Returns the undo. */
export function onIssueChanges(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Null when the answers do not reach back to `at`. */
export function changedSince(repository: string, at: number): IssueChanges | null {
  const stretch = stretchOf(keyOf(repository));
  if (!stretch) return null;
  // A list of all open issues also answers for a moment before the stretch: what is not in it is not open.
  const allOpen = stretch.allOpen && stretch.allOpen.at >= at ? stretch.allOpen.numbers : null;
  if (at < stretch.from && !allOpen) return null;
  return {
    complete: at >= stretch.from,
    states: new Map([...stretch.states].flatMap(([number, known]) => (known.at >= at ? [[number, known.state] as const] : []))),
    allOpen, until: stretch.until, mark: stretch.mark,
  };
}

/** What was known of the issues at a moment, with the changes since. An issue that the changes do not settle is left out. */
export function withChanges(known: ReadonlyMap<number, IssueState>, { states, allOpen }: IssueChanges): Map<number, IssueState> {
  return new Map([...known].map(([number, state]) => [number, states.get(number) ?? (allOpen ? (allOpen.has(number) ? 'open' : 'closed') : state)]));
}
