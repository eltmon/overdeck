/**
 * Issue numbers GitHub once named closed, kept over a restart (PAN-7251).
 *
 * The pipeline gather asks GitHub for the state of every issue that has a
 * branch and is not in the list of open issues: hundreds after a start, though
 * nearly all were closed long ago. A number that is remembered here is not
 * asked again while a complete list of open issues lacks it.
 *
 * A wrong "closed" is worse than a slow read, so both must hold:
 * - GitHub itself said "closed" for this very number, once. An issue that never
 *   was is always asked about.
 * - The list is proven complete, or rests on one that is with the changes since
 *   (`restsOnProven`, PAN-7621). A list that was cut off proves nothing, and all are asked.
 * A change the tracker reports drops the number (`forgetClosedIssue`).
 *
 * The same holds for a number that is no issue (PAN-7442): a branch can be named
 * after a pull request. GitHub said `NOT_FOUND` for it once, and the number is
 * forgotten as soon as an answer names an issue that has it.
 *
 * For showing and ordering issues only. What deletes, archives or closes asks
 * GitHub for its one issue (`cloister/issue-closed.ts`) and never reads this.
 */
export interface KnownClosedStore {
  getStale(tracker: string, cacheKey: string): { data: unknown } | null;
  set(tracker: string, cacheKey: string, data: unknown): void;
}

/** The open issues one gather listed. */
export interface OpenIssueListing {
  numbers: readonly number[];
  /** See `restsOnProven` in `open-issue-list.ts`. */
  restsOnProven: boolean;
}

const CACHE_TRACKER = 'known-closed-issues';

let store: KnownClosedStore | null = null;
const byRepo = new Map<string, Set<number>>();

export function setKnownClosedStore(next: KnownClosedStore | null): void {
  store = next;
  byRepo.clear();
}

/** Numbers that are no issue, in the same store. */
const noneKey = (key: string): string => `${key}#none`;

const repoKey = (owner: string, repo: string): string => `${owner}/${repo}`.toLowerCase();

/** `key` is a `repoKey` or its `noneKey`. */
function closedIn(key: string): Set<number> {
  const known = byRepo.get(key);
  if (known) return known;
  let numbers: number[] = [];
  try {
    const data = store?.getStale(CACHE_TRACKER, key)?.data;
    if (Array.isArray(data)) numbers = data.filter((value): value is number => Number.isInteger(value));
  } catch (error) {
    console.warn('[pipeline-membership] could not read the known closed issues:', error instanceof Error ? error.message : String(error));
  }
  const closed = new Set(numbers);
  byRepo.set(key, closed);
  return closed;
}

function save(key: string, closed: ReadonlySet<number>): void {
  try {
    store?.set(CACHE_TRACKER, key, [...closed].sort((a, b) => a - b));
  } catch (error) {
    console.warn('[pipeline-membership] could not keep the known closed issues:', error instanceof Error ? error.message : String(error));
  }
}

/** Take over GitHub's answers: a closed issue is remembered, an open one forgotten, and neither is "no issue". */
export function noteIssueStates(owner: string, repo: string, answers: ReadonlyArray<{ number: number; state: 'open' | 'closed' }>): void {
  const key = repoKey(owner, repo);
  const closed = closedIn(key);
  let changed = false;
  for (const { number, state } of answers) {
    if (state === 'closed' ? !closed.has(number) : closed.has(number)) {
      changed = true;
      if (state === 'closed') closed.add(number); else closed.delete(number);
    }
  }
  if (changed) save(key, closed);
  forgetNone(key, answers.map(({ number }) => number));
}

function forgetNone(key: string, numbers: readonly number[]): void {
  const none = closedIn(noneKey(key));
  const before = none.size;
  if (before === 0) return;
  for (const number of numbers) none.delete(number);
  if (none.size !== before) save(noneKey(key), none);
}

/** GitHub said that these numbers are no issue. Not for a number it merely gave no state for. */
export function noteNoIssues(owner: string, repo: string, numbers: readonly number[]): void {
  const key = noneKey(repoKey(owner, repo));
  const none = closedIn(key);
  const before = none.size;
  for (const number of numbers) none.add(number);
  if (none.size !== before) save(key, none);
}

export function isKnownNoIssue(owner: string, repo: string, number: number): boolean {
  return closedIn(noneKey(repoKey(owner, repo))).has(number);
}

export function forgetClosedIssue(owner: string, repo: string, number: number): void {
  const key = repoKey(owner, repo);
  const closed = closedIn(key);
  if (closed.delete(number)) save(key, closed);
  forgetNone(key, [number]);
}

/** Those of `numbers` that need no question: named closed before, and missing from a complete list of open issues. */
export function stillClosedIssues(owner: string, repo: string, numbers: readonly number[], open: OpenIssueListing | undefined): Set<number> {
  if (!open?.restsOnProven) return new Set();
  return missingFrom(open, numbers, closedIn(repoKey(owner, repo)));
}

/** Those of `numbers` that need no question because they are no issue; under the same condition. */
export function stillNoIssues(owner: string, repo: string, numbers: readonly number[], open: OpenIssueListing | undefined): Set<number> {
  if (!open?.restsOnProven) return new Set();
  return missingFrom(open, numbers, closedIn(noneKey(repoKey(owner, repo))));
}

function missingFrom(open: OpenIssueListing, numbers: readonly number[], known: ReadonlySet<number>): Set<number> {
  const listed = new Set(open.numbers);
  return new Set(numbers.filter((number) => known.has(number) && !listed.has(number)));
}
