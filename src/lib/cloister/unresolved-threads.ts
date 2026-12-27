/**
 * Unresolved review threads per open PR (PAN-4753 WI-7, FR-15), for the
 * merge-train board's `unresolved_conversations` blocker.
 *
 * One GraphQL question for all GitHub repos that need a read (PAN-7600). It asks
 * for 30 open PRs with up to 50 threads each, which GitHub prices at about one
 * point per repo.
 *
 * Where the local GitHub state is served (PAN-7396), a repo is read again only
 * after one of its open PRs changed or a review thread event arrived, and else
 * every {@link UNRESOLVED_THREADS_MAX_AGE_MS}: GitHub tells nobody but a
 * webhook that a thread was resolved. What was known is given out at once, also
 * after a restart, and the new counts at the next read of the board.
 *
 * Never fails the board: without an answer the last counts stay, and a repo that
 * was never read has none.
 */
import { githubGraphqlPartial } from '../github-quota/graphql-partial.js';
import { gitHubLocalState } from '../github-state/local-state.js';
import type { KeptAnswers } from '../kept-answers.js';
import { withNetworkLane } from '../network/network-call.js';

/** How long one repo's thread counts are served before the forge is read again. */
export const UNRESOLVED_THREADS_TTL_MS = 2 * 60_000;
export const UNRESOLVED_THREADS_MAX_AGE_MS = 30 * 60_000;
/** The projects of a board ask within a moment of each other, so that one question holds them all. */
const ASK_TOGETHER_MS = 100;

type Counts = ReadonlyMap<number, number>;
/** `prs`: the open PRs and when each changed. `events`: how many thread events had come when it was read. `isLost`: GitHub gave no answer, and the counts are older. */
interface Known { prs: string; events: number; at: number; counts: Counts; isLost?: boolean }
/** `prs` is empty when a thread event came later: then they are read again. */
interface Saved { prs: string; at: number; counts: Array<[number, number]> }

const known = new Map<string, Known>();
const threadEvents = new Map<string, number>();
const reading = new Map<string, Promise<Counts>>();
let waiting: Map<string, (counts: Counts | null) => void> | null = null;
let kept: Pick<KeptAnswers<unknown>, 'get' | 'set'> | null = null;

const KEPT_MARK = 'counts';
const keptKey = (key: string): string => `threads:${key}`;

function save(key: string, prs: string, { at, counts }: Known): void {
  kept?.set(keptKey(key), KEPT_MARK, { prs, at, counts: [...counts] } satisfies Saved);
}

/** Only the primary dashboard calls this. */
export function keepThreadCounts(next: typeof kept): void {
  kept = next;
}

/** A webhook said that a review thread of this repo was resolved or opened again. */
export function noteReviewThreadEvent(repoSlug: string): void {
  const key = repoSlug.toLowerCase();
  threadEvents.set(key, (threadEvents.get(key) ?? 0) + 1);
  const last = known.get(key);
  if (last) save(key, '', last);
}

export function resetUnresolvedThreadsForTests(): void {
  known.clear();
  threadEvents.clear();
  reading.clear();
  waiting = null;
}

interface RawRepository { pullRequests?: { nodes?: Array<{ number?: number; reviewThreads?: { nodes?: Array<{ isResolved?: boolean }> } }> } }

/** PR number → unresolved threads, without the zeros. */
function countsOf(repository: RawRepository): Counts {
  return new Map((repository.pullRequests?.nodes ?? []).flatMap(({ number, reviewThreads }): Array<[number, number]> => {
    const open = (reviewThreads?.nodes ?? []).filter(({ isResolved }) => isResolved === false).length;
    return typeof number === 'number' && open > 0 ? [[number, open]] : [];
  }));
}

/** One question. Null for a repo that GitHub did not answer for. */
async function askGitHub(repos: readonly string[]): Promise<Array<Counts | null>> {
  const parts = repos.map((slug, index) => {
    const [owner, name] = slug.split('/');
    return `r${index}:repository(owner:${JSON.stringify(owner)},name:${JSON.stringify(name)}){`
      + 'pullRequests(states:OPEN,first:30,orderBy:{field:UPDATED_AT,direction:DESC}){nodes{number reviewThreads(first:50){nodes{isResolved}}}}}';
  });
  try {
    const { data } = await withNetworkLane('background', () => githubGraphqlPartial<Record<string, RawRepository | null>>(
      `query{${parts.join(' ')} rateLimit{cost remaining limit resetAt}}`, {}, { caller: 'github-state' }));
    return repos.map((_, index) => {
      const repository = data[`r${index}`];
      return repository?.pullRequests ? countsOf(repository) : null;
    });
  } catch {
    return repos.map(() => null);
  }
}

function askTogether(repoSlug: string): Promise<Counts | null> {
  if (!waiting) {
    const mine = waiting = new Map();
    setTimeout(() => {
      if (waiting === mine) waiting = null;
      const repos = [...mine.keys()];
      void askGitHub(repos).then((answers) => { for (const [index, repo] of repos.entries()) mine.get(repo)!(answers[index]!); });
    }, ASK_TOGETHER_MS);
  }
  const mine = waiting;
  return new Promise((resolve) => { mine.set(repoSlug, resolve); });
}

/** PR number → unresolved review threads for the repo `owner/name`. Never rejects. */
export async function listUnresolvedThreadCounts(repoSlug: string): Promise<Counts> {
  if (!/^[^/]+\/[^/]+$/.test(repoSlug)) return new Map();
  const local = gitHubLocalState();
  const key = repoSlug.toLowerCase();
  const open = local?.openPullRequests(repoSlug)?.value;
  let last = known.get(key);
  if (local && !open) {
    void local.refresh({ repository: repoSlug });
    return last?.counts ?? new Map();
  }
  if (open?.length === 0) return new Map();
  const events = threadEvents.get(key) ?? 0;
  // Without a local state nobody can tell what changed. A restart lists the same PRs in another order.
  const prs = open ? JSON.stringify(open.map((pr): [number, unknown] => [pr.key.number, pr.updatedAt]).sort(([a], [b]) => a - b)) : '';
  if (!last && open) {
    const saved = kept?.get(keptKey(key), KEPT_MARK)?.value as Saved | undefined;
    // `events: 0`: those that came since the start came after it.
    if (saved) known.set(key, last = { prs: saved.prs, events: 0, at: saved.at, counts: new Map(saved.counts) });
  }
  const isSame = open !== undefined && last?.prs === prs && last.events === events && !last.isLost;
  if (last && Date.now() - last.at < (isSame ? UNRESOLVED_THREADS_MAX_AGE_MS : UNRESOLVED_THREADS_TTL_MS)) return last.counts;

  const before = last;
  const next = reading.get(key) ?? askTogether(repoSlug).then((counts) => {
    // Without an answer the last counts stay, and the next try comes after 2 minutes, not at every read of the board.
    const now: Known = { prs, events, at: Date.now(), counts: counts ?? before?.counts ?? new Map(), isLost: counts === null };
    known.set(key, now);
    if (counts && open) save(key, (threadEvents.get(key) ?? 0) === events ? prs : '', now);
    return now.counts;
  }).finally(() => reading.delete(key));
  reading.set(key, next);
  return last?.counts ?? next;
}
