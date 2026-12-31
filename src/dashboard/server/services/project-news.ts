/**
 * PAN-7685: what changed in a project since a person was last there, from what this machine already knows.
 *
 * One call answers for all projects and reads each source once: the local GitHub state, the seen rows and, only when
 * GitHub's own list does not reach back to the look, the merges that Overdeck recorded. It never asks GitHub and never
 * wakes its reader. It is for display only, so an answer saved before the last start counts, with its own age.
 *
 * GitHub is asked for the 30 finished pull requests changed last, and a row is kept for 7 days. {@link completeFrom}
 * says how far back that is the whole truth; before it, a count is a lower limit. Accepted: more than 30 merges while
 * the machine was offline can be counted short.
 */
import type { NewsPull, ProjectNews, ProjectNewsBody } from '@overdeck/contracts';

import { listMergesSince, type RecordedMerge } from '../../../lib/cloister/delivery-timelines.js';
import { createSettledTtlPromiseCache } from '../../../lib/concurrency.js';
import { isPipelineBranch } from '../../../lib/github-state/interest.js';
import { gitHubLocalStateForDisplay, type GitHubLocalState, type LocalAnswer, type LocalPullRequest } from '../../../lib/github-state/local-state.js';
import { FIRST_FINISHED_PAGE } from '../../../lib/github-state/pulse.js';
import { FINISHED_PR_TTL_MS, MAX_PR_RECORDS } from '../../../lib/github-state/store.js';
import { openOrOwn } from '../../../lib/github-state/own-part.js';
import { listProjectSeen, visitSince, type ProjectSeenRow } from '../../../lib/overdeck/project-seen.js';
import { listProjectsAsync } from '../../../lib/projects.js';
import type { SocialPrincipalKey } from '../../../lib/teams/team-social.js';
import { isProjectOfOthers, projectCodeRepositories } from './project-repositories.js';
import { quietRedMain } from './red-main.js';

/**
 * An answer that GitHub confirmed longer ago than this proves nothing about the merges since. A quiet repository is
 * asked about every 6 hours (PAN-7683), and the page shows up to when it has seen.
 */
const STALE_MS = 7 * 60 * 60_000;
const MAX_LISTED_PULLS = 20;
/** Finding the repositories reads git config for each project. */
const REPOSITORIES_TTL_MS = 60_000;

export interface ProjectNewsDeps {
  /** Registry key to the `owner/name`s that have the code of the project. */
  repositories: () => Promise<ReadonlyMap<string, readonly string[]>>;
  localState: () => Pick<GitHubLocalState, 'finishedPullRequests' | 'openPullRequests' | 'ownPullRequests'> | null;
  seen: (person: SocialPrincipalKey) => ProjectSeenRow[];
  mergesSince: (sinceMs: number) => RecordedMerge[];
  quietMain: (key: string) => boolean;
  /** PAN-8099. Asked after `repositories()` answered, which it reads. */
  ofOthers: (key: string) => boolean;
}

const cachedRepositories = createSettledTtlPromiseCache<'all', Map<string, string[]>>(REPOSITORIES_TTL_MS);
let cachedKeys = '';

/** Kept for a minute, and read again at once when a project was added, renamed or removed. */
async function registeredRepositories(): Promise<ReadonlyMap<string, readonly string[]>> {
  const keys = JSON.stringify((await listProjectsAsync()).map(({ key }) => key));
  if (keys !== cachedKeys) cachedRepositories.invalidate(undefined, { includeInFlight: true });
  cachedKeys = keys;
  return cachedRepositories('all', projectCodeRepositories);
}

const DEFAULT_DEPS: ProjectNewsDeps = {
  repositories: registeredRepositories,
  localState: gitHubLocalStateForDisplay,
  seen: listProjectSeen,
  mergesSince: listMergesSince,
  quietMain: (key) => quietRedMain(key) !== null,
  ofOthers: isProjectOfOthers,
};

interface RepositoryState {
  open: LocalAnswer<LocalPullRequest[]> | null;
  finished: LocalAnswer<LocalPullRequest[]> | null;
}

const timeOf = (iso: string | null): number | null => {
  const ms = iso === null ? Number.NaN : Date.parse(iso);
  return Number.isNaN(ms) ? null : ms;
};

/** From when on the list holds every merge; Infinity when it proves nothing. */
function completeFrom(finished: LocalAnswer<LocalPullRequest[]> | null, storeIsFull: boolean, nowMs: number): number {
  if (!finished || storeIsFull || nowMs - finished.confirmedAt > STALE_MS) return Infinity;
  const kept = nowMs - FINISHED_PR_TTL_MS;
  if (finished.value.length < FIRST_FINISHED_PAGE) return kept;
  // Not the oldest row: an old pull request that somebody follows is in the list too.
  const newestFirst = finished.value.map((pr) => timeOf(pr.updatedAt) ?? Infinity).sort((a, b) => (a === b ? 0 : b - a));
  return Math.max(kept, newestFirst[FIRST_FINISHED_PAGE - 1]!);
}

/** GitHub waits for a review. Overdeck's own pipeline reviews its branches, so those do not wait for a person. */
function waitsForReview(pr: LocalPullRequest): boolean {
  return pr.state === 'open' && !pr.isDraft && pr.reviewDecision !== 'APPROVED'
    && (pr.reviewRequested || pr.reviewDecision === 'REVIEW_REQUIRED')
    && !(isPipelineBranch(pr.headBranch) && !pr.fromFork);
}

const pullOf = (repository: string, number: number, title: string | null, at: number | null): NewsPull => (
  { repository, number, title, url: `https://github.com/${repository}/pull/${number}`, at }
);

/** One pull request opens its page, several a search over the project's repositories. */
function hrefOf(pulls: readonly NewsPull[], query: string, repositories: readonly string[]): string | null {
  if (pulls.length <= 1) return pulls[0]?.url ?? null;
  const search = [query, ...repositories.map((repository) => `repo:${repository}`)].join(' ');
  return `https://github.com/search?type=pullrequests&q=${encodeURIComponent(search)}`;
}

const newestFirst = (pulls: NewsPull[]): NewsPull[] => pulls.sort((a, b) => (b.at ?? 0) - (a.at ?? 0));

/**
 * The news of all registered projects, counted from each last look; with `project`, of that one only, counted from the
 * look before this visit and with its pull requests. No projects when `project` is not registered. Writes nothing.
 */
export async function readProjectNews(
  { person, nowMs, project }: { person: SocialPrincipalKey; nowMs: number; project?: string },
  deps: ProjectNewsDeps = DEFAULT_DEPS,
): Promise<ProjectNewsBody> {
  const repositoriesOf = await deps.repositories();
  const wanted = [...repositoriesOf].filter(([key]) => project === undefined || key === project);
  if (wanted.length === 0) return { asOf: nowMs, projects: [] };

  const local = deps.localState();
  const states = new Map<string, RepositoryState>();
  let rows = 0;
  // Of all projects, also when one is asked for: the store drops rows once all lists together are too long.
  for (const repository of [...repositoriesOf.values()].flat()) {
    const id = repository.toLowerCase();
    if (states.has(id)) continue;
    const state = { open: local && openOrOwn(local, repository), finished: local?.finishedPullRequests(repository) ?? null };
    states.set(id, state);
    rows += (state.open?.value.length ?? 0) + (state.finished?.value.length ?? 0);
  }
  const storeIsFull = rows >= MAX_PR_RECORDS;
  const seen = new Map(deps.seen(person).map((row) => [row.key, row]));

  const drafts = wanted.map(([key, repositories]) => {
    const row = seen.get(key);
    const since = project !== undefined ? visitSince(row, nowMs) : row ? { lookedAtMs: row.lookedAtMs, seenToMs: row.seenToMs } : null;
    const own = repositories.map((repository) => ({ repository, state: states.get(repository.toLowerCase())! }));
    const from = Math.max(...own.map(({ state }) => completeFrom(state.finished, storeIsFull, nowMs)));
    return { key, repositories: [...repositories], since, own, from, isComplete: since !== null && repositories.length > 0 && from <= since.seenToMs };
  });

  // One query for all projects, and none when GitHub's own lists are enough.
  const short = drafts.flatMap(({ since, isComplete, repositories }) => (since && !isComplete && repositories.length > 0 ? [since.seenToMs] : []));
  const recorded = new Map<string, RecordedMerge[]>();
  for (const merge of short.length > 0 ? deps.mergesSince(Math.min(...short)) : []) {
    const id = merge.repository.toLowerCase();
    recorded.set(id, [...recorded.get(id) ?? [], merge]);
  }

  const projects = drafts.map(({ key, repositories, since, own, from, isComplete }): ProjectNews => {
    const merged: NewsPull[] = [];
    const reviews: NewsPull[] = [];
    const seenTo: number[] = [];
    for (const { repository, state: { open, finished } } of own) {
      for (const pr of open?.value ?? []) if (waitsForReview(pr)) reviews.push(pullOf(repository, pr.key.number, pr.title, timeOf(pr.updatedAt)));
      const merges = (finished?.value ?? []).flatMap((pr) => {
        const at = pr.state === 'merged' ? timeOf(pr.mergedAt) : null;
        return at === null ? [] : [pullOf(repository, pr.key.number, pr.title, at)];
      });
      // A webhook can be ahead of the last confirmation.
      if (finished) seenTo.push(Math.max(finished.confirmedAt, ...merges.map(({ at }) => at!)));
      if (!since) continue;
      if (!isComplete) {
        const known = new Set(merges.map(({ number }) => number));
        for (const { prNumber, mergedAt } of recorded.get(repository.toLowerCase()) ?? []) {
          if (!known.has(prNumber)) merges.push(pullOf(repository, prNumber, null, mergedAt));
        }
      }
      merged.push(...merges.filter(({ at }) => at! > since.seenToMs));
    }
    newestFirst(merged);
    newestFirst(reviews);
    return {
      key,
      repositories,
      ...(deps.ofOthers(key) ? { ofOthers: true } : {}),
      quietMain: deps.quietMain(key),
      since,
      seenToMs: Math.min(nowMs, ...seenTo),
      merges: since && {
        count: merged.length,
        atLeast: !isComplete,
        knownFromMs: isComplete || !Number.isFinite(from) ? null : from,
        href: hrefOf(merged, `is:pr is:merged merged:>${new Date(since.seenToMs).toISOString()}`, repositories),
      },
      reviews: { count: reviews.length, href: hrefOf(reviews, 'is:pr is:open draft:false', repositories) },
      unread: own.filter(({ state }) => !state.open || !state.finished).map(({ repository }) => repository),
      ...(project === undefined ? {} : { pulls: { merges: merged.slice(0, MAX_LISTED_PULLS), reviews: reviews.slice(0, MAX_LISTED_PULLS) } }),
    };
  });
  return { asOf: nowMs, projects };
}
