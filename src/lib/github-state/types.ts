/**
 * PAN-6698 WI-13: the records of the GitHub state store.
 *
 * The store covers pull requests. CI per commit already has a record, the
 * commit ring of `github-wait/commit-ring.ts` (PAN-6839); the reducers and the
 * reader write to a ring too, instead of keeping a second CI model.
 */
import type { PrChecksState, PullRequestKey, PullRequestState } from '@overdeck/contracts';

import type { CheckRow } from '../ci/checks-rule.js';
import { referenceLinesOf } from '../issue-pr-reference.js';
import { isOwnRepository, type RepositoryRef } from '../pr-head-repository.js';

export interface CheckRunRecord extends CheckRow {
  id: number;
  suiteId: number | null;
  name: string;
  status: string;
  conclusion: string | null;
  completedAt: string | null;
}

export interface StatusRecord {
  context: string;
  state: string;
  /** Where it leads. A Dagger Cloud status is a test check by this alone (PAN-4589). */
  targetUrl: string | null;
  /** GitHub's time of the status (ms). */
  at: number;
}

export interface PrRecord {
  key: PullRequestKey;
  state: PullRequestState;
  isDraft: boolean;
  title: string;
  headBranch: string | null;
  /** The head branch is in a fork, so its name says nothing about an issue (PAN-6285). True until a payload names the head repository. */
  fromFork: boolean;
  headSha: string | null;
  baseBranch: string | null;
  /** Null while GitHub computes it, or before it was read. */
  mergeable: boolean | null;
  /** GitHub's `reviewDecision`; undefined until a review batch answered for this PR. */
  reviewDecision: string | null | undefined;
  reviewRequested: boolean;
  /** By the shared checks rule, advisory checks left out. */
  checks: PrChecksState;
  author: string | null;
  updatedAt: string | null;
  mergedAt: string | null;
  closedAt: string | null;
  /** The commit a merge made; null while the PR is not merged, or when GitHub did not say. */
  mergeCommitSha: string | null;
  /** The lines of the body that can name its ticket (`referenceLinesOf`); null when they are too long to keep. Absent until a payload had the body. */
  referenceLines?: string | null;
  /** Increases when a visible field changes. */
  version: number;
  /** When the store last accepted facts about this PR (ms). */
  observedAt: number;
  /** When a visible field last changed (ms). */
  changedAt: number;
}

/** What one payload or REST row says about a PR; an absent field says nothing. */
export type PrFacts = { number: number } & Partial<Pick<PrRecord,
  | 'state' | 'isDraft' | 'title' | 'headBranch' | 'fromFork' | 'headSha' | 'baseBranch' | 'mergeable' | 'reviewDecision'
  | 'reviewRequested' | 'author' | 'updatedAt' | 'mergedAt' | 'closedAt' | 'mergeCommitSha' | 'referenceLines'>>;

/** A pull request as the REST API and the webhooks spell it. */
export interface RestPullRequest {
  number: number;
  state?: string;
  draft?: boolean;
  title?: string;
  /** Null for an empty one. */
  body?: string | null;
  merged?: boolean;
  merged_at?: string | null;
  merge_commit_sha?: string | null;
  closed_at?: string | null;
  updated_at?: string | null;
  mergeable?: boolean | null;
  head?: { ref?: string; sha?: string; repo?: RepositoryRef | null } | null;
  base?: { ref?: string; repo?: RepositoryRef | null } | null;
  user?: { login?: string } | null;
  requested_reviewers?: unknown[] | null;
  requested_teams?: unknown[] | null;
}

export interface RestCheckRun {
  id?: number;
  name?: string;
  status?: string;
  conclusion?: string | null;
  started_at?: string | null;
  completed_at?: string | null;
  check_suite?: { id?: number } | null;
}

/** `mergeable` is left out: a list row has none, and only some webhooks say something about it. */
export function factsFromRest(pr: RestPullRequest): PrFacts {
  const merged = pr.merged === true || Boolean(pr.merged_at);
  return {
    number: pr.number,
    ...(pr.state === undefined ? {} : { state: merged ? 'merged' as const : pr.state === 'closed' ? 'closed' as const : 'open' as const }),
    ...(pr.draft === undefined ? {} : { isDraft: pr.draft }),
    ...(pr.title === undefined ? {} : { title: pr.title }),
    ...(pr.body === undefined ? {} : { referenceLines: referenceLinesOf(pr.body ?? '') }),
    ...(pr.head?.ref === undefined ? {} : { headBranch: pr.head.ref, fromFork: !isOwnRepository(pr.head.repo, pr.base?.repo) }),
    ...(pr.head?.sha === undefined ? {} : { headSha: pr.head.sha }),
    ...(pr.base?.ref === undefined ? {} : { baseBranch: pr.base.ref }),
    ...(pr.user === undefined ? {} : { author: pr.user?.login ?? null }),
    ...(pr.updated_at === undefined ? {} : { updatedAt: pr.updated_at }),
    ...(pr.merged_at === undefined ? {} : { mergedAt: pr.merged_at }),
    ...(pr.closed_at === undefined ? {} : { closedAt: pr.closed_at }),
    // On an open PR this is GitHub's trial merge.
    ...(merged && pr.merge_commit_sha ? { mergeCommitSha: pr.merge_commit_sha } : {}),
    ...(pr.requested_reviewers === undefined && pr.requested_teams === undefined
      ? {} : { reviewRequested: (pr.requested_reviewers?.length ?? 0) + (pr.requested_teams?.length ?? 0) > 0 }),
  };
}

export function checkRunFromRest(run: RestCheckRun): CheckRunRecord | null {
  if (run.id === undefined || !run.name) return null;
  return {
    id: run.id, suiteId: run.check_suite?.id ?? null, name: run.name, status: run.status ?? 'queued',
    conclusion: run.conclusion ?? null, startedAt: run.started_at ?? null, completedAt: run.completed_at ?? null,
  };
}
