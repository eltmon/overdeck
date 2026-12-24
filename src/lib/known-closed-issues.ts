/**
 * Issue numbers GitHub once named closed, kept over a restart (PAN-7251).
 *
 * The pipeline gather asks GitHub for the state of every issue that has a
 * branch and is not in the list of open issues: hundreds after a start, though
 * nearly all were closed long ago. A number that is remembered here is not
 * asked again while a complete list of open issues lacks it.
 *
 * A wrong "closed" is worse than a slow read, so both must hold:
 * - GitHub itself said "closed" for this very number. An open issue that a
 *   list happens to miss was never named closed, so it is always asked about.
 * - The list is proven complete: read in one go, no number twice, and as many
 *   as GitHub counts. A list that was cut off proves nothing, and all are asked.
 * A change the tracker reports drops the number (`forgetClosedIssue`).
 *
 * For showing and ordering issues only. What deletes, archives or closes asks
 * GitHub for its one issue (`cloister/issue-closed.ts`) and never reads this.
 */
export interface KnownClosedStore {
  getStale(tracker: string, cacheKey: string): { data: unknown } | null;
  set(tracker: string, cacheKey: string, data: unknown): void;
}

/** The open issues one gather listed, and GitHub's own count of them. */
export interface OpenIssueListing {
  numbers: readonly number[];
  count: () => Promise<number>;
}

const CACHE_TRACKER = 'known-closed-issues';

let store: KnownClosedStore | null = null;
const byRepo = new Map<string, Set<number>>();

export function setKnownClosedStore(next: KnownClosedStore | null): void {
  store = next;
  byRepo.clear();
}

const repoKey = (owner: string, repo: string): string => `${owner}/${repo}`.toLowerCase();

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

/** Take over GitHub's answers: a closed issue is remembered, an open one forgotten. */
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
}

export function forgetClosedIssue(owner: string, repo: string, number: number): void {
  const key = repoKey(owner, repo);
  const closed = closedIn(key);
  if (closed.delete(number)) save(key, closed);
}

async function isComplete({ numbers, count }: OpenIssueListing): Promise<boolean> {
  if (new Set(numbers).size !== numbers.length) return false;
  try {
    return await count() === numbers.length;
  } catch {
    return false; // Not proven, so every issue is asked about.
  }
}

/** Those of `numbers` that need no question: named closed before, and missing from a complete list of open issues. */
export async function stillClosedIssues(owner: string, repo: string, numbers: readonly number[], open: OpenIssueListing | undefined): Promise<Set<number>> {
  if (!open) return new Set();
  const closed = closedIn(repoKey(owner, repo));
  const listed = new Set(open.numbers);
  const candidates = numbers.filter((number) => closed.has(number) && !listed.has(number));
  return candidates.length > 0 && await isComplete(open) ? new Set(candidates) : new Set();
}
