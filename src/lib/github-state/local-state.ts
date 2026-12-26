/**
 * PAN-7396: what this machine knows about GitHub, for readers that must not ask GitHub.
 *
 * The primary dashboard registers the provider while `github_reader.mode` is
 * `serve`. Every other process, and `off` mode, has none. A leaf module, so
 * readers do not load the store.
 *
 * `null` always means "not known". It is never "none", "closed" or "merged": a
 * caller that guards an action must read GitHub itself, whatever this says.
 */
import type { PrRecord } from './types.js';
import type { CheckRow } from '../ci/checks-rule.js';

export interface LocalAnswer<T> {
  value: T;
  /** When GitHub last confirmed it (ms). */
  confirmedAt: number;
  /** Loaded from disk after a start and not confirmed since. */
  restored: boolean;
}

export type LocalPullRequest = PrRecord & {
  checkRows: Array<CheckRow & { completedAt?: string | null }>;
  /** The advisory ones, which `checkRows` leaves out. Absent in what an older version saved. */
  advisoryRows?: LocalPullRequest['checkRows'];
  /** True while GitHub says that something runs and no row shows what: the checks are not finished then, whatever the rows say. */
  statusUnknown?: boolean;
  /**
   * False while the head commit's checks were not read: `checks` is then
   * `pending` and `checkRows` empty because nobody looked, not because none
   * ran. Only pull requests somebody works on, watches or waits on are read.
   */
  checksRead: boolean;
};

export interface GitHubLocalState {
  /** The repository's open pull requests. */
  openPullRequests: (repository: string) => LocalAnswer<LocalPullRequest[]> | null;
  /** Pull requests that merged or closed lately, newest first. A PR absent from it may still have merged. */
  finishedPullRequests: (repository: string) => LocalAnswer<LocalPullRequest[]> | null;
  pullRequest: (repository: string, number: number) => LocalAnswer<LocalPullRequest> | null;
  pullRequestByHead: (repository: string, branch: string) => LocalAnswer<LocalPullRequest> | null;
  /** GitHub's `updatedAt` of the repository's most recently changed issue: it moves when any issue changes. */
  issuesChangedAt: (repository: string) => LocalAnswer<string> | null;
  /** Head commit and rolled-up CI state of the default branch. */
  defaultBranch: (repository: string) => LocalAnswer<{ sha: string; checks: 'success' | 'failure' | 'pending' | 'none' }> | null;
  /** Ask for a pulse soon; several requests become one. Resolves when it has been applied, or could not be made. */
  refresh: (options?: { repository?: string }) => Promise<void>;
  /** Somebody waits on this repository, so it is asked about more often until the returned function is called. */
  hold: (repository: string) => () => void;
  /** After each applied pulse or webhook, with the repositories whose answer changed. */
  onChange: (listener: (repositories: readonly string[]) => void) => () => void;
}

let provider: GitHubLocalState | null = null;

/** Returns the function that takes the registration back. */
export function setGitHubLocalState(next: GitHubLocalState): () => void {
  provider = next;
  return () => { if (provider === next) provider = null; };
}

/** What GitHub confirmed since this process started. Null when this process holds no GitHub state. */
export function gitHubLocalState(): GitHubLocalState | null {
  if (!provider) return null;
  const held = provider;
  const confirmed = <T>(answer: LocalAnswer<T> | null): LocalAnswer<T> | null => (answer?.restored ? null : answer);
  return {
    ...held,
    openPullRequests: (repository) => confirmed(held.openPullRequests(repository)),
    finishedPullRequests: (repository) => confirmed(held.finishedPullRequests(repository)),
    pullRequest: (repository, number) => confirmed(held.pullRequest(repository, number)),
    pullRequestByHead: (repository, branch) => confirmed(held.pullRequestByHead(repository, branch)),
    issuesChangedAt: (repository) => confirmed(held.issuesChangedAt(repository)),
    defaultBranch: (repository) => confirmed(held.defaultBranch(repository)),
  };
}

/**
 * Also what was saved before the last start, for a page that shows its age.
 * Never for code that starts, stops, messages, merges or closes anything.
 */
export function gitHubLocalStateForDisplay(): GitHubLocalState | null {
  return provider;
}
