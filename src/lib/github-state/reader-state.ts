/** What the reader of the GitHub state (`reader.ts`) keeps of each repository between two pulses. */
import type { ListPage } from './detail-reads.js';
import type { LocalAnswer, LocalDefaultBranch } from './local-state.js';
import type { RepositoryView } from './local-view.js';
import type { PulseBranch, Rollup } from './pulse.js';

export interface Task {
  at: number;
  run: () => Promise<void>;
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
  tasks: Map<string, Task>;
  failures: Map<string, { count: number; message: string; retryAt: number; noAnswer: boolean; spreadOut: boolean }>;
  checks: Map<number, LastRead>;
  mergeableFollowUps: Map<number, number>;
  ciHead: PulseBranch | null;
  ci: LastRead | null;
  ciWantedAt: number | null;
  view: RepositoryView | null;
}
