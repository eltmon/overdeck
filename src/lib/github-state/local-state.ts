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
import { firstAnswer } from '../network/first-answer.js';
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

/** The own part of a repository with more than 1000 open pull requests (`own-part.ts`). `branches`: those that were asked for, so that no pull request on one of them means that none is open. */
export type OwnPullRequests = LocalAnswer<LocalPullRequest[]> & { branches: readonly string[] };

/** `issuesChangedAt` of a repository without issues. GitHub said so, which differs from "not known". */
export const NO_ISSUES = 'none';

export interface LocalDefaultBranch {
  sha: string;
  checks: 'success' | 'failure' | 'pending' | 'none';
  /**
   * The id of the folder `.github/workflows`, null without one (PAN-7477). Left out when GitHub did not
   * say, and when the project's CI runs on another branch.
   */
  workflows?: string | null;
  /** The branch, and the date of its newest commit (PAN-7680). Both or none: left out when GitHub did not say the date, and in what an older version saved. */
  name?: string;
  committedAt?: string;
  /** The repository as GitHub calls it now: another name than the one that was asked about after a rename (PAN-7743). */
  nameOnGitHub?: string;
  /** PAN-8099: whether the `gh` user can push to the repository. Absent means not known, which counts as their own. */
  canPush?: boolean;
}

export interface RefreshOptions {
  repository?: string;
  /** Something changed that the state cannot have yet. Without it the asker only lacks an answer, and a copy takes the one of the dashboard while that is fresh (PAN-7615). */
  changed?: boolean;
  /** An approval came, and a merge waits for the answer: it goes with the next follow-up, 2 minutes later at most, also in low-data mode (PAN-7615, PAN-7614). */
  soon?: boolean;
}

export interface GitHubLocalState {
  /** False until GitHub's first answer after a start, and while a copy of the state is too old to say what changed. */
  current: () => boolean;
  /** The repository's open pull requests, all of them. Null also for a repository with more than 1000 (PAN-7902). */
  openPullRequests: (repository: string) => LocalAnswer<LocalPullRequest[]> | null;
  /**
   * Of a repository with more than 1000 open pull requests: those of this computer and its account, and the branches that
   * were asked for. Null for every other one. One that is absent may still be open: see `knowsBranch` in `own-part.ts`.
   */
  ownPullRequests?: (repository: string) => OwnPullRequests | null;
  /** Pull requests that merged or closed lately, newest first. A PR absent from it may still have merged. */
  finishedPullRequests: (repository: string) => LocalAnswer<LocalPullRequest[]> | null;
  pullRequest: (repository: string, number: number) => LocalAnswer<LocalPullRequest> | null;
  pullRequestByHead: (repository: string, branch: string) => LocalAnswer<LocalPullRequest> | null;
  /** GitHub's `updatedAt` of the repository's most recently changed issue: it moves when any issue changes. `NO_ISSUES` when it has none. */
  issuesChangedAt: (repository: string) => LocalAnswer<string> | null;
  /** Head commit and rolled-up CI state of the default branch. */
  defaultBranch: (repository: string) => LocalAnswer<LocalDefaultBranch> | null;
  /** Ask for a pulse soon; several requests become one. Resolves when it has been applied, or could not be made. */
  refresh: (options?: RefreshOptions) => Promise<void>;
  /** Reads the checks of a pull request whose `checksRead` is false. Resolves also when that failed. Absent where only a copy is held. */
  readChecks?: (repository: string, number: number) => Promise<void>;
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
  const confirmed = <A extends LocalAnswer<unknown>>(answer: A | null): A | null => (answer?.restored ? null : answer);
  return {
    ...held,
    openPullRequests: (repository) => confirmed(held.openPullRequests(repository)),
    ownPullRequests: (repository) => confirmed(held.ownPullRequests?.(repository) ?? null),
    finishedPullRequests: (repository) => confirmed(held.finishedPullRequests(repository)),
    pullRequest: (repository, number) => confirmed(held.pullRequest(repository, number)),
    pullRequestByHead: (repository, branch) => confirmed(held.pullRequestByHead(repository, branch)),
    issuesChangedAt: (repository) => confirmed(held.issuesChangedAt(repository)),
    defaultBranch: (repository) => confirmed(held.defaultBranch(repository)),
  };
}

/**
 * PAN-7441: runs `pass`, a patrol that asks GitHub about what changed, once
 * that is known. The network door would hold its calls too, but by then it has
 * chosen its candidates, and would ask for what the answer makes needless.
 *
 * Runs at once where this process holds no GitHub state. When nothing is known
 * at the end of the wait, `pass` does not run: the patrol's next tick tries again.
 */
export function whenGitHubKnown(pass: () => void): void {
  const run = () => { if (provider?.current() ?? true) pass(); };
  const first = firstAnswer('api.github.com');
  if (first) void first.then(run);
  else run();
}

/**
 * Also what was saved before the last start, for a page that shows its age.
 * Never for code that starts, stops, messages, merges or closes anything.
 */
export function gitHubLocalStateForDisplay(): GitHubLocalState | null {
  return provider;
}
