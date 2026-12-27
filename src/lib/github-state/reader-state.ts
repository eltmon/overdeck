/** What the reader of the GitHub state (`reader.ts`) needs, and what it keeps of each repository between two pulses. */
import type { GitHubQuotaPool } from '@overdeck/contracts';

import type { CheckRow } from '../ci/checks-rule.js';
import type { ListPage, ReaderRequest } from './detail-reads.js';
import type { LocalAnswer, LocalDefaultBranch } from './local-state.js';
import type { RepositoryView } from './local-view.js';
import type { PulseBranch, PulseGraphql, Rollup } from './pulse.js';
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
  /** The PRs whose checks are kept current. */
  interest: (repository: string) => Promise<ReadonlySet<number>>;
  /** The PRs somebody waits on now: their running checks are read at every pulse. */
  heldPullRequests: (repository: string) => readonly number[];
  /** Repositories somebody waits on, beyond those held through `hold`. */
  heldRepositories: () => Promise<Iterable<string>>;
  /** Whether webhooks of this repository reach this process now. */
  webhooksArrive: (repository: string) => boolean;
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
  /** Null: every repository. */
  repository: string | null;
  asked: boolean;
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
  /** When GitHub last answered for the open PRs, completely (ms). */
  confirmedAt: number | null;
  finishedAt: number | null;
  issuesChangedAt: LocalAnswer<string> | null;
  defaultBranch: LocalAnswer<LocalDefaultBranch> | null;
  defaultBranchName: string | null;
  failure: { reason: string; since: number } | null;
  /** Open in the store, but no longer open on GitHub: merged, closed or gone. */
  gone: Set<number>;
  /** As the last pulse saw each open PR's head. */
  rollups: Map<number, { sha: string; rollup: Rollup | undefined }>;
  finishedPage: number;
  pages: ListPage[];
  /** A pulse for this repository alone is wanted at this time. */
  wantedAt: number | null;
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

const MINUTE = 60_000;
/** After so many failures in a row: 30 seconds, doubled each time, at most 15 minutes. */
export const backoff = (count: number): number => Math.min(30_000 * 2 ** (count - 1), 15 * MINUTE);
/** 5, 10, 20, 40, then 60 minutes: what is read without a sign of change is read ever more rarely. Less half a minute, because no pulse is exactly on time. */
export const quietWait = (quiet: number): number => Math.min(5 * MINUTE * 2 ** quiet, 60 * MINUTE) - MINUTE / 2;
export const isRunning = (row: CheckRow): boolean => (row.status ? row.status !== 'completed' : ['pending', 'expected'].includes((row.state ?? '').toLowerCase()));
