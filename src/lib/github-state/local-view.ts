/**
 * PAN-7396: what is known about one repository, as plain data. The dashboard
 * builds it from the store, saves it to disk, and serves it to the deacon; all
 * three turn it into the same `GitHubLocalState` here.
 */
import { firstAnswer } from '../network/first-answer.js';
import type { GitHubLocalState, LocalAnswer, LocalDefaultBranch, LocalPullRequest } from './local-state.js';
import type { OwnPullRequests } from './own-part.js';

export interface RepositoryView {
  open: LocalAnswer<LocalPullRequest[]> | null;
  /** Only of a repository with more than 1000 open pull requests, whose `open` is null (PAN-7902). Null until it was answered. */
  own?: OwnPullRequests | null;
  finished: LocalAnswer<LocalPullRequest[]> | null;
  issuesChangedAt: LocalAnswer<string> | null;
  defaultBranch: LocalAnswer<LocalDefaultBranch> | null;
}

/** How current the reader's data is, for the operator. */
export interface GitHubReaderStatus {
  /** The start of the last pulse GitHub answered (ms), and when the next one is due. */
  lastPulseAt: number | null;
  nextPulseAt: number | null;
  /** Until the first pulse after a start: when GitHub last confirmed what is shown from disk. Absent when nothing was saved. */
  savedAt?: number;
  /** Why the last pulse got no answer at all; null when it did. */
  failure: { reason: string; since: number } | null;
  repositories: Record<string, { confirmedAt: number | null; failure: { reason: string; since: number } | null }>;
}

/** What the dashboard serves to the deacon. */
export interface GitHubLocalStateSnapshot {
  /** Changes with any answer; a reader that has it gets `unchanged`. */
  version: string;
  status: GitHubReaderStatus;
  repositories: Record<string, RepositoryView>;
  /** PAN-7441: GitHub has not answered since the dashboard's start, so this is not known to be current. */
  waiting?: true;
}

export function asRestored(view: RepositoryView): RepositoryView {
  const restored = <A extends LocalAnswer<unknown>>(answer: A | null): A | null => (answer === null ? null : { ...answer, restored: true });
  return { ...(view.own ? { own: restored(view.own) } : {}), open: restored(view.open), finished: restored(view.finished), issuesChangedAt: restored(view.issuesChangedAt), defaultBranch: restored(view.defaultBranch) };
}

export function localStateFrom(
  viewOf: (repository: string) => RepositoryView | null,
  actions: Pick<GitHubLocalState, 'refresh' | 'hold' | 'onChange'> & Partial<Pick<GitHubLocalState, 'current' | 'readChecks'>>,
): GitHubLocalState {
  const view = (repository: string) => viewOf(repository.toLowerCase());
  const find = (repository: string, matches: (pr: LocalPullRequest) => boolean): LocalAnswer<LocalPullRequest> | null => {
    const held = view(repository);
    // A confirmed list answers before one that was only saved, and an open pull request before a finished one.
    const lists = [held?.open ?? null, held?.own ?? null, held?.finished ?? null].sort((a, b) => Number(a?.restored ?? true) - Number(b?.restored ?? true));
    for (const list of lists) {
      const value = list?.value.find(matches);
      if (list && value) return { value, confirmedAt: list.confirmedAt, restored: list.restored };
    }
    return null;
  };
  return {
    current: () => firstAnswer('api.github.com') === null,
    ...actions,
    openPullRequests: (repository) => view(repository)?.open ?? null,
    ownPullRequests: (repository) => view(repository)?.own ?? null,
    finishedPullRequests: (repository) => view(repository)?.finished ?? null,
    pullRequest: (repository, number) => find(repository, (pr) => pr.key.number === number),
    pullRequestByHead: (repository, branch) => find(repository, (pr) => !pr.fromFork && pr.headBranch?.toLowerCase() === branch.toLowerCase()),
    issuesChangedAt: (repository) => view(repository)?.issuesChangedAt ?? null,
    defaultBranch: (repository) => view(repository)?.defaultBranch ?? null,
  };
}
