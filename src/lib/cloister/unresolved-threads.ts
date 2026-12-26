/**
 * Unresolved review threads per open PR (PAN-4753 WI-7, FR-15), for the
 * merge-train board's `unresolved_conversations` blocker.
 *
 * One GraphQL read per GitHub repo, cached per repo for
 * {@link UNRESOLVED_THREADS_TTL_MS}. The query asks for 30 open PRs with up to
 * 50 threads each, which GitHub prices at one point, so a board polled every
 * 15 s costs at most 30 points an hour per repo.
 *
 * Where the local GitHub state is served (PAN-7396), a repo is read again only
 * after one of its open PRs changed or a review thread event arrived, and else
 * every {@link UNRESOLVED_THREADS_MAX_AGE_MS}: GitHub tells nobody but a
 * webhook that a thread was resolved. A read without an answer keeps the last counts.
 *
 * Never fails the board: a failed or rate-limited read returns an empty map,
 * and the board then shows the other five blocker types for that poll.
 */
import { createSettledTtlPromiseCache } from '../concurrency.js';
import { isNoAnswer } from '../github-quota/no-answer.js';
import { runGh } from '../github-quota/run-gh.js';
import { gitHubLocalState } from '../github-state/local-state.js';
import { withNetworkLane } from '../network/network-call.js';

/** How long one repo's thread counts are served before the forge is read again. */
export const UNRESOLVED_THREADS_TTL_MS = 2 * 60_000;
export const UNRESOLVED_THREADS_MAX_AGE_MS = 30 * 60_000;

const QUERY = `query($owner: String!, $name: String!) {
  repository(owner: $owner, name: $name) {
    pullRequests(states: OPEN, first: 30, orderBy: { field: UPDATED_AT, direction: DESC }) {
      nodes { number reviewThreads(first: 50) { nodes { isResolved } } }
    }
  }
}`;

interface ThreadsResponse {
  data?: { repository?: { pullRequests?: { nodes?: Array<{
    number?: number;
    reviewThreads?: { nodes?: Array<{ isResolved?: boolean }> };
  }> } } };
}

export interface UnresolvedThreadsDeps {
  /** Runs `gh api graphql`; returns stdout. */
  gh?: (args: string[], cwd: string) => Promise<string>;
}

const cache = createSettledTtlPromiseCache<string, ReadonlyMap<number, number>>(UNRESOLVED_THREADS_TTL_MS);

interface KnownCounts { of: string; at: number; counts: ReadonlyMap<number, number> }
const known = new Map<string, KnownCounts>();
const threadEvents = new Map<string, number>();
const reading = new Map<string, Promise<ReadonlyMap<number, number>>>();

/** A webhook said that a review thread of this repo was resolved or opened again. */
export function noteReviewThreadEvent(repoSlug: string): void {
  const key = repoSlug.toLowerCase();
  threadEvents.set(key, (threadEvents.get(key) ?? 0) + 1);
}

export function resetUnresolvedThreadsForTests(): void {
  known.clear();
  threadEvents.clear();
  reading.clear();
}

/** Counts per change of the repo's open PRs. Undefined where no local state is served. */
function countsPerChange(repoSlug: string, read: () => Promise<ReadonlyMap<number, number>>): Promise<ReadonlyMap<number, number>> | undefined {
  const local = gitHubLocalState();
  if (!local) return undefined;
  const key = repoSlug.toLowerCase();
  const last = known.get(key);
  const open = local.openPullRequests(repoSlug)?.value;
  if (!open) {
    void local.refresh({ repository: repoSlug });
    return Promise.resolve(last?.counts ?? new Map());
  }
  if (open.length === 0) return Promise.resolve(new Map());
  const of = JSON.stringify([threadEvents.get(key) ?? 0, open.map((pr) => [pr.key.number, pr.updatedAt])]);
  const age = last ? Date.now() - last.at : Infinity;
  if (last && age < (last.of === of ? UNRESOLVED_THREADS_MAX_AGE_MS : UNRESOLVED_THREADS_TTL_MS)) return Promise.resolve(last.counts);
  const running = reading.get(key);
  if (running) return running;
  const next = read().catch((error: unknown) => {
    if (isNoAnswer(error)) return null;
    return new Map<number, number>();
  }).then((counts) => {
    if (counts === null) return last?.counts ?? new Map<number, number>();
    known.set(key, { of, at: Date.now(), counts });
    return counts;
  }).finally(() => reading.delete(key));
  reading.set(key, next);
  return next;
}

async function defaultGh(args: string[], cwd: string): Promise<string> {
  return (await withNetworkLane('background', () => runGh(args, { caller: 'github-state', cwd, timeout: 20_000 }))).stdout;
}

/** Parse the GraphQL answer into PR number → unresolved thread count (zeros omitted). */
export function parseUnresolvedThreads(stdout: string): Map<number, number> {
  const out = new Map<number, number>();
  const parsed = JSON.parse(stdout) as ThreadsResponse;
  for (const pr of parsed.data?.repository?.pullRequests?.nodes ?? []) {
    if (typeof pr.number !== 'number') continue;
    const open = (pr.reviewThreads?.nodes ?? []).filter((thread) => thread.isResolved === false).length;
    if (open > 0) out.set(pr.number, open);
  }
  return out;
}

/**
 * PR number → unresolved review threads for the repo `owner/name`, read from
 * `cwd`. Empty on any failure, never thrown.
 */
export async function listUnresolvedThreadCounts(
  repoSlug: string,
  cwd: string,
  deps: UnresolvedThreadsDeps = {},
): Promise<ReadonlyMap<number, number>> {
  const [owner, name] = repoSlug.split('/');
  if (!owner || !name) return new Map();
  const read = async (): Promise<ReadonlyMap<number, number>> => {
    const stdout = await (deps.gh ?? defaultGh)(
      ['api', 'graphql', '-f', `query=${QUERY}`, '-f', `owner=${owner}`, '-f', `name=${name}`],
      cwd,
    );
    return parseUnresolvedThreads(stdout);
  };
  // A failed read settles as an empty map, so it is cached like a good one
  // and a rate-limited repo is not re-read on every board poll.
  const safeRead = () => read().catch(() => new Map<number, number>());
  // Injected deps bypass the shared cache so tests stay independent.
  return deps.gh ? safeRead() : countsPerChange(repoSlug, read) ?? cache(repoSlug, safeRead);
}
