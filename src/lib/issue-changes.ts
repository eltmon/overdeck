/**
 * PAN-7496: which issues of a repository changed since a moment, from the
 * answers the pipeline membership gets anyway (`pipeline-membership-batch.ts`).
 *
 * Each answer names every issue that changed at or after its `since`. Answers
 * that follow each other without a gap make one stretch of time, and only
 * inside it is anything known. A gap, or a moment before the stretch, is "not
 * known" and never "nothing changed".
 *
 * For showing and ordering issues only. What closes, merges or deletes asks
 * GitHub for its one issue.
 */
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
const keyOf = (repository: string): string => repository.toLowerCase();

export function noteIssueChanges(repository: string, { readAt, since, issues, labelled, mark }: ChangesAnswer): void {
  const key = keyOf(repository);
  const last = stretches.get(key);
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
}

/** Null when the answers do not reach back to `at`. */
export function changedSince(repository: string, at: number): IssueChanges | null {
  const stretch = stretches.get(keyOf(repository));
  if (!stretch) return null;
  // A list of all open issues also answers for a moment before the stretch: what is not in it is not open.
  const allOpen = stretch.allOpen && stretch.allOpen.at >= at ? stretch.allOpen.numbers : null;
  if (at < stretch.from && !allOpen) return null;
  return {
    states: new Map([...stretch.states].flatMap(([number, known]) => (known.at >= at ? [[number, known.state] as const] : []))),
    allOpen, until: stretch.until, mark: stretch.mark,
  };
}

/** What was known of the issues at a moment, with the changes since. An issue that the changes do not settle is left out. */
export function withChanges(known: ReadonlyMap<number, IssueState>, { states, allOpen }: IssueChanges): Map<number, IssueState> {
  return new Map([...known].map(([number, state]) => [number, states.get(number) ?? (allOpen ? (allOpen.has(number) ? 'open' : 'closed') : state)]));
}

export function resetIssueChangesForTests(): void {
  stretches.clear();
}
