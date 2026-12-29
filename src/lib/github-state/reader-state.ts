/** What the reader of the GitHub state (`reader.ts`) needs, and what it keeps of each repository between two pulses. */
import type { GitHubQuotaPool } from '@overdeck/contracts';

import type { CheckRow } from '../ci/checks-rule.js';
import type { SaidPlan } from './check-plans.js';
import type { ListPage, ReaderRequest } from './detail-reads.js';
import type { LocalAnswer, LocalDefaultBranch } from './local-state.js';
import type { RepositoryView } from './local-view.js';
import { newOwnPart, type OwnPart, type OwnPullRequests } from './own-part.js';
import type { PulseMark } from './pulse-marks.js';
import { FIRST_FINISHED_PAGE, type PulseBranch, type PulseGraphql, type Rollup } from './pulse.js';
import type { SavedState } from './saved.js';
import type { GitHubStateStore } from './store.js';

export type ReaderLimit = GitHubQuotaPool | 'graphql';

export interface GitHubStateReaderDeps {
  store: GitHubStateStore;
  graphql: PulseGraphql;
  rest: ReaderRequest;
  readCi: (repository: string, branch: string, rest: ReaderRequest) => Promise<void>;
  /** The branch whose CI is tracked; null for a repository without one. */
  ciBranch: (repository: string) => string | null;
  /** The newest CI run has not ended, or a suite is not tied to its workflow yet. */
  ciUnsettled: (repository: string) => { running: boolean; unidentified: boolean };
  /** Webhooks already said about this commit of the CI branch what the pulse says. */
  ciEventsAgree: (repository: string, sha: string, rollup: Rollup | undefined) => boolean;
  listRepositories: () => Promise<readonly string[]>;
  /** How often the repository should be checked, and why. */
  planOf: (repository: string) => SaidPlan;
  /** Told which repositories wait for their first turn since the start, and for how long that counts (`deferred.ts`). */
  noteDeferred?: (repositories: readonly string[], validMs: number) => void;
  /** The PRs whose checks are kept current. */
  interest: (repository: string) => Promise<ReadonlySet<number>>;
  /** The PRs somebody waits on now: their running checks are read at every pulse. */
  heldPullRequests: (repository: string) => readonly number[];
  /** Repositories somebody waits on, beyond those held through `hold`. */
  heldRepositories: () => Promise<Iterable<string>>;
  /** Whether webhooks of this repository reach this process now. */
  webhooksArrive: (repository: string) => boolean;
  /**
   * The branches of this computer whose pull requests are asked for in a repository with more than 1000 open ones, the
   * most important first and without duplicates (PAN-7902). Null when git failed.
   */
  workBranches?: (repository: string) => Promise<readonly string[] | null>;
  /** Whether a dashboard page is open or something runs. */
  attended: () => Promise<boolean>;
  /** Whose limit a REST read of the repository spends. */
  poolOf: (repository: string) => Promise<GitHubQuotaPool>;
  /** What was known before the start. */
  saved?: SavedState;
}

export interface ReaderUsage {
  app: number;
  user: number;
  graphql: number;
  notModified: number;
}

export interface Task {
  at: number;
  run: () => Promise<void>;
  /** A person or an agent asked for it: the budget for looks does not hold it (PAN-7552). */
  asked?: boolean;
}

/** Somebody who waits for a pulse. */
export interface Waiter {
  /** Null: every repository, or without `asked` every required one. */
  repository: string | null;
  asked: boolean;
  /** For all of them: not before this time, and which were tried since. */
  at: number;
  tried: Set<string>;
  resolve: () => void;
}

/** What was known when something was last read, to tell whether it may have changed. */
export interface LastRead {
  sha: string;
  rollup: Rollup | undefined;
  at: number;
  /** Reads in a row that brought nothing new. */
  quiet: number;
  /** GitHub says pending, no known row runs, and the commit statuses that may be the reason have not answered (PAN-7420). */
  statusUnknown?: boolean;
}

export interface RepoState {
  repository: string;
  askedAt: number | null;
  /** When GitHub last answered for the open PRs, completely (ms). Null while only the own part is tracked. */
  confirmedAt: number | null;
  /** Set while the repository has too many open PRs to track them all (PAN-7902). */
  own: OwnPart | null;
  finishedAt: number | null;
  /** What a short answer is compared with. Null: nothing whole was answered since the start or since a webhook. */
  mark: PulseMark | null;
  issuesChangedAt: LocalAnswer<string> | null;
  defaultBranch: LocalAnswer<LocalDefaultBranch> | null;
  defaultBranchName: string | null;
  failure: { reason: string; since: number } | null;
  /** It was in a request that failed as too large, and is asked with at most `group` of the others until it is known which one it is (PAN-7683). */
  suspect: { group: number } | null;
  /** How often it failed in a request of its own while GitHub answered others. */
  aloneFailures: number;
  /** Open in the store, but no longer open on GitHub: merged, closed or gone. */
  gone: Set<number>;
  /** As the last pulse saw each open PR's head. */
  rollups: Map<number, { sha: string; rollup: Rollup | undefined }>;
  finishedPage: number;
  pages: ListPage[];
  /** A pulse for this repository alone is wanted at this time. */
  wantedAt: number | null;
  /** Somebody lacks an answer about it: it goes ahead of the others in the next pulse. */
  movedUp: boolean;
  /** When an approval was said that no pulse has confirmed: a merge waits for it (PAN-7668). */
  approvedAt: number | null;
  tasks: Map<string, Task>;
  failures: Map<string, { count: number; message: string; retryAt: number; noAnswer: boolean; spreadOut: boolean; overBudget: boolean }>;
  checks: Map<number, LastRead>;
  mergeableFollowUps: Map<number, number>;
  ciHead: PulseBranch | null;
  ci: LastRead | null;
  ciWantedAt: number | null;
  view: RepositoryView | null;
}

/** Nothing is known of it yet. With an own part saved before the start, the first question is already the narrow one. */
export const newRepoState = (repository: string, savedOwn?: OwnPullRequests | null): RepoState => ({
  repository, askedAt: null, confirmedAt: null, own: savedOwn ? newOwnPart(savedOwn) : null, finishedAt: null, mark: null, issuesChangedAt: null, defaultBranch: null, defaultBranchName: null, failure: null, suspect: null, aloneFailures: 0,
  gone: new Set(), rollups: new Map(), finishedPage: FIRST_FINISHED_PAGE, pages: [], wantedAt: null, movedUp: false, approvedAt: null, tasks: new Map(), failures: new Map(),
  checks: new Map(), mergeableFollowUps: new Map(), ciHead: null, ci: null, ciWantedAt: null, view: null,
});

const MINUTE = 60_000;
/** A review decision or `mergeable` a webhook left open is asked for this much later, together with whatever else changed. */
export const FOLLOW_UP_DELAY_MS = 10_000;
/** The CI branch's runs are kept current this long after somebody last asked for them. */
const CI_WANTED_MS = 60 * MINUTE;
export const isCiWanted = ({ ciWantedAt }: RepoState): boolean => ciWantedAt !== null && Date.now() - ciWantedAt < CI_WANTED_MS;
/** After so many failures in a row: 30 seconds, doubled each time, at most 15 minutes. */
export const backoff = (count: number): number => Math.min(30_000 * 2 ** (count - 1), 15 * MINUTE);
/** 5, 10, 20, 40, then 60 minutes: what is read without a sign of change is read ever more rarely. Less half a minute, because no pulse is exactly on time. */
export const quietWait = (quiet: number): number => Math.min(5 * MINUTE * 2 ** quiet, 60 * MINUTE) - MINUTE / 2;
export const isRunning = (row: CheckRow): boolean => (row.status ? row.status !== 'completed' : ['pending', 'expected'].includes((row.state ?? '').toLowerCase()));
