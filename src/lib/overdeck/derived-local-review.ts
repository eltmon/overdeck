/**
 * PAN-8021: the derived state of an issue whose project stays on this computer
 * (`push_policy: never`). It has no pull request, so what a forge would answer
 * comes from the server's own records (`review_run_records`,
 * `local_pipeline_records`) and the local branches, never from the workspace
 * journal, which the work agent can write.
 *
 * `loadPushFacts` is the one loader both doors of `derived-issue-state.ts` call:
 * the operator-push facts of every issue, and for an issue that stays local, or
 * was merged that way before its project's policy changed, also `localReview` and
 * what replaces the pull request facts. For every other issue it reads one
 * indexed row set and starts no git.
 *
 * Git runs in the registered checkout. What two commits say about each other
 * never changes, so those answers are kept in memory by both commits.
 *
 * Types are structural here, so this module does not import
 * `derived-issue-state.ts` back (`lint:circular` counts type-only imports).
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { promisify } from 'node:util';

import type { DerivedBranchState, DerivedLocalReview, IssueState } from '@overdeck/contracts';

import { listLocalPipelineRecords, newestLocalMerge, type LocalPipelineRecord } from '../cloister/local-pipeline-records.js';
import type { MergeRefusal } from '../cloister/merge-refusal.js';
import { listReviewRunRecords, newestDispatch, newestVerdictFor, type ReviewRunRecord } from '../cloister/review-run-records.js';
import { serverReviewedHeads } from '../cloister/reviewed-heads.js';
import { mergeTreeEnv, withPrivateWorktree } from '../git/private-worktree.js';
import { resolveProjectReposForIssue } from '../project-repos.js';
import { issueStaysLocal } from '../projects/stays-local.js';
import { onlyPlanningSince } from './branch-work.js';
import { localMergeRefusalFact } from './derived-merge-refusal.js';
import { loadOperatorPushFacts, visibleOperatorPush, type OperatorPushFacts } from './derived-operator-push.js';
import { getOverdeckDatabasePath } from './paths.js';

export { visibleOperatorPush };

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 15_000;

/** What `loadPushFacts` adds to the facts of an issue. The four after `localReview` replace what a forge or `origin` said. */
export interface PushFacts extends OperatorPushFacts {
  staysLocal?: true;
  localReview?: DerivedLocalReview;
  pr?: undefined;
  prUnknown?: false;
  prMerged?: boolean;
  branch?: DerivedBranchState;
  onlyPlanning?: boolean;
  mergeRefusal?: MergeRefusal;
}

/** The one repository of an issue that stays local. */
export interface LocalRepository {
  readonly dir: string;
  readonly branch: string;
  readonly targetBranch: string;
}

export function localRepositoryOf(issueId: string): LocalRepository | null {
  const repo = resolveProjectReposForIssue(issueId)?.[0];
  return repo ? { dir: repo.repoPath, branch: repo.sourceBranch, targetBranch: repo.targetBranch } : null;
}

async function git(dir: string, args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd: dir, encoding: 'utf-8', timeout: GIT_TIMEOUT_MS })).stdout.trim();
}

/** Answers about two commits, which never change. A failed read is not kept. */
function keptByCommits<T>(ask: (dir: string, one: string, other: string) => Promise<T>): (dir: string, one: string, other: string) => Promise<T> {
  const answers = new Map<string, Promise<T>>();
  return (dir, one, other) => {
    const key = `${dir}\0${one}\0${other}`;
    const kept = answers.get(key);
    if (kept) return kept;
    const answer = ask(dir, one, other);
    answers.set(key, answer);
    if (answers.size > 1_000) answers.delete(answers.keys().next().value!);
    answer.catch(() => { if (answers.get(key) === answer) answers.delete(key); });
    return answer;
  };
}

/** How many commits `head` has that `target` lacks. */
const commitsAhead = keptByCommits(async (dir, head, target) => Number(await git(dir, ['rev-list', '--count', `${target}..${head}`])));

/** Whether the commit `head` is in `target`. */
export const commitIsIn = keptByCommits((dir, head, target) => git(dir, ['merge-base', '--is-ancestor', head, target]).then(
  () => true,
  // Exit code 1 answers no; anything else is an error.
  (error: unknown) => { if ((error as { code?: unknown }).code === 1) return false; throw error; },
));

/** Whether `head` merges into `target` without a conflict, asked in a private tree, never in the workspace. */
export const commitsMergeCleanly = keptByCommits((dir, head, target) => withPrivateWorktree({ dir }, head, (tree) =>
  execFileAsync('git', ['merge-tree', '--write-tree', '--name-only', target, head], { cwd: tree.dir, env: mergeTreeEnv(tree), encoding: 'utf-8', timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }).then(
    () => true,
    (error: unknown) => { if ((error as { code?: unknown }).code === 1) return false; throw error; },
  )));

export interface LocalHeads {
  /** The commit of the issue's branch; null when the branch is gone. */
  readonly head: string | null;
  /** The commit of the local target branch; null when there is none. */
  readonly target: string | null;
  /** When the branch's commit was made (epoch seconds). */
  readonly committedAt?: number;
}

/** Where the issue's branch and its target are now, in one git process. */
export async function readLocalHeads(repo: LocalRepository): Promise<LocalHeads> {
  const refs = [repo.branch, repo.targetBranch].map((name) => `refs/heads/${name}`);
  const lines = (await git(repo.dir, ['for-each-ref', '--format=%(refname) %(objectname) %(committerdate:unix)', ...refs])).split('\n').map((line) => line.split(' '));
  const [branch, target] = refs.map((ref) => lines.find(([name]) => name === ref));
  return { head: branch?.[1] ?? null, target: target?.[1] ?? null, ...(branch?.[2] ? { committedAt: Number(branch[2]) } : {}) };
}

const short = (sha: string): string => sha.slice(0, 8);

/** The commit the newest review approved, or why there is none. Both are null while a review has given no verdict. */
function reviewAnswer(reviews: readonly ReviewRunRecord[], issueId: string): { verdict: ReviewRunRecord | null; approved: string | null } {
  const dispatch = newestDispatch(reviews);
  const verdict = dispatch ? newestVerdictFor(reviews, dispatch.record.runId, dispatch.index) : null;
  const proven = verdict?.verdict === 'APPROVED' ? serverReviewedHeads(reviews, issueId) : null;
  return { verdict, approved: proven && 'heads' in proven ? proven.heads[''] ?? null : null };
}

/**
 * The local review of an issue, or undefined while none was requested. `reviews`
 * and `records` are the issue's rows, oldest first. What happened before a merge
 * that is still in the target belongs to that merge, not to new work.
 */
export async function deriveLocalReview(
  issueId: string,
  repo: LocalRepository,
  heads: LocalHeads,
  reviews: readonly ReviewRunRecord[],
  records: readonly LocalPipelineRecord[],
): Promise<DerivedLocalReview | undefined> {
  const { head, target } = heads;
  const merge = newestLocalMerge(records);
  const mergeHolds = merge !== null && target !== null && await commitIsIn(repo.dir, merge.head, target);
  if (mergeHolds && (head === null || head === merge.head)) {
    return { head: merge.head, reviewState: 'approved', checks: 'green', mergeable: null, merged: true };
  }
  if (head === null) return undefined;

  const since = mergeHolds ? merge.recordedAt : 0;
  const { verdict, approved } = reviewAnswer(reviews.filter((record) => record.recordedAt > since), issueId);
  const request = records.findLast((record) => record.kind === 'requested' && record.recordedAt > since);
  if (!request && !verdict) return undefined;

  const verified = records.some((record) => record.kind === 'verified' && record.head === head);
  const checks = verified ? 'green' as const : 'pending' as const;
  const not = (reviewState: DerivedLocalReview['reviewState'], blockedBy: string, mergeable: boolean | null = null): DerivedLocalReview =>
    ({ head, reviewState, checks, mergeable, merged: false, blockedBy });

  if (verdict?.verdict === 'CHANGES_REQUESTED' && !(request && request.recordedAt > verdict.recordedAt)) {
    return not('changes-requested', 'The review asks for changes.');
  }
  if (approved !== head && request?.head === head && request.recordedAt > (verdict?.recordedAt ?? 0)) {
    return not('review-requested', `The review of commit ${short(head)} was requested and has not answered yet.`);
  }
  if (approved !== null && approved !== head) {
    return not('review-requested', `The branch moved: the review approved commit ${short(approved)}, and the branch is at ${short(head)}. Run pan done ${issueId} to have the new commit reviewed.`);
  }
  if (approved === null) {
    if (verdict?.verdict === 'APPROVED') return not('review-requested', `The approval does not count: ${verdict.unproven ?? 'its commit is not on record'}. Run pan review request ${issueId}.`);
    return not('review-requested', request && request.head !== head
      ? `The branch moved from commit ${short(request.head)} to ${short(head)} after its review was requested. Run pan done ${issueId} to have the new commit reviewed.`
      : `No review has approved commit ${short(head)} yet.`);
  }
  if (!verified) return not('approved', `The checks have not passed for commit ${short(head)}.`);
  if (target === null) return not('approved', `There is no local branch ${repo.targetBranch} to merge into.`);
  const clean = await commitsMergeCleanly(repo.dir, head, target).catch(() => null);
  if (clean === true) return { head, reviewState: 'approved', checks, mergeable: true, merged: false };
  return clean === null
    ? not('approved', `Git could not tell whether commit ${short(head)} merges into ${repo.targetBranch}.`)
    : not('approved', `The branch conflicts with ${repo.targetBranch}. Run pan sync-main ${issueId}, resolve the conflict, commit, then run pan done ${issueId}.`, false);
}

/** The local review of an issue as it is now. Throws when git or the records cannot be read. */
export async function readLocalReview(issueId: string): Promise<DerivedLocalReview | undefined> {
  const id = issueId.toUpperCase();
  const repo = localRepositoryOf(id);
  return repo ? deriveLocalReview(id, repo, await readLocalHeads(repo), listReviewRunRecords(id), listLocalPipelineRecords(id)) : undefined;
}

/** Whether the issue was merged on this computer, as its record and git say. Never throws. */
export async function localMergeVerdict(issueId: string): Promise<{ merged: boolean; reason: string; unreadable?: true }> {
  if (newestLocalMerge(localRecords(issueId.toUpperCase())) === null) return { merged: false, reason: `No merge of ${issueId} on this computer is on record` };
  try {
    const review = await readLocalReview(issueId);
    return review?.merged
      ? { merged: true, reason: `Commit ${short(review.head)} is in the local target branch` }
      : { merged: false, reason: `The merged commit of ${issueId} is not in the local target branch, or its branch went on` };
  } catch (error) {
    return { merged: false, reason: `The local merge of ${issueId} could not be read: ${error instanceof Error ? error.message : String(error)}`, unreadable: true };
  }
}

export interface LocalLanding {
  readonly merged: boolean;
  readonly reason: string;
  /** The newest `merged` record; null when Overdeck merged nothing here. */
  readonly record: LocalPipelineRecord | null;
}

/**
 * How an issue ends that ends on this computer: its project stays here, or it
 * was merged here before the project's policy changed and its branch did not go
 * on since. Null for every other issue; its forge has the answer. Close-out, the
 * removal of folders and the deletion of branches ask this first. Never throws.
 */
export async function localLanding(issueId: string): Promise<LocalLanding | null> {
  const id = issueId.toUpperCase();
  const record = newestLocalMerge(localRecords(id));
  if (record === null && !issueStaysLocal(id)) return null;
  const { merged, reason } = await localMergeVerdict(id);
  return merged || issueStaysLocal(id) ? { merged, reason, record } : null;
}

/** Why deleting the issue's branch would lose commits that the local target lacks, or null. For an issue with a {@link localLanding}. */
export async function commitsNotInLocalTarget(issueId: string): Promise<string | null> {
  const repo = localRepositoryOf(issueId.toUpperCase());
  if (!repo) return `no project is configured for ${issueId}`;
  const { head, target } = await readLocalHeads(repo);
  if (head === null) return null;
  if (target === null) return `there is no local branch ${repo.targetBranch}`;
  return await commitIsIn(repo.dir, head, target) ? null : `${repo.branch} has commits that are not in the local branch ${repo.targetBranch}`;
}

/** The state a local review means while nothing is merged; undefined without one. */
export function localReviewStateOf(review: DerivedLocalReview | undefined): IssueState | undefined {
  if (!review || review.merged) return undefined;
  if (review.reviewState === 'changes-requested') return 'changes-requested';
  return review.reviewState === 'approved' && review.checks === 'green' && review.mergeable === true ? 'ready' : 'in-review';
}

async function branchFacts(issueId: string, repo: LocalRepository, heads: LocalHeads): Promise<Pick<PushFacts, 'branch' | 'onlyPlanning'>> {
  if (heads.head === null || heads.target === null) return { branch: undefined };
  const branch: DerivedBranchState = {
    name: repo.branch,
    aheadOfMain: await commitsAhead(repo.dir, heads.head, heads.target),
    pushed: false,
    ...(heads.committedAt ? { committedAt: new Date(heads.committedAt * 1000).toISOString() } : {}),
  };
  if (branch.aheadOfMain === 0) return { branch };
  const onlyPlanning = await onlyPlanningSince(repo.dir, branch, issueId, `refs/heads/${repo.targetBranch}`);
  return { branch, ...(onlyPlanning === undefined ? {} : { onlyPlanning }) };
}

/** The issue's `local_pipeline_records`; none when this home has no database yet, or it cannot be read. */
function localRecords(issueId: string): LocalPipelineRecord[] {
  try {
    return existsSync(getOverdeckDatabasePath()) ? listLocalPipelineRecords(issueId) : [];
  } catch (error) {
    console.warn(`[local-review] ${issueId}: its records could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

/**
 * The push facts of the derived state (see the module comment). `closed`: the
 * tracker says the issue is closed, which decides its state, so git is not asked.
 * Never throws.
 */
export async function loadPushFacts(issueId: string, workspacePath: string | null, closed = false): Promise<PushFacts> {
  const id = issueId.toUpperCase();
  const pushFacts = loadOperatorPushFacts(issueId, workspacePath);
  const staysLocal = issueStaysLocal(issueId);
  const records = localRecords(id);
  if (!staysLocal && (closed || newestLocalMerge(records) === null)) return pushFacts;

  const facts: PushFacts = staysLocal ? { operatorPushPolicy: true, staysLocal: true, pr: undefined, prUnknown: false, prMerged: false } : pushFacts;
  // Nobody pushes for this project, so a wait from before the policy changed is over.
  if (staysLocal && pushFacts.operatorPush?.status === 'nothing-to-push') facts.operatorPush = pushFacts.operatorPush;
  if (closed || (workspacePath === null && records.length === 0)) return facts;
  try {
    const repo = localRepositoryOf(issueId);
    if (!repo) return facts;
    const heads = await readLocalHeads(repo);
    const localReview = await deriveLocalReview(id, repo, heads, records.length > 0 ? listReviewRunRecords(id) : [], records);
    // The policy changed since the merge, and the branch went on: a pull request says the rest.
    if (!staysLocal && !localReview?.merged) return facts;
    return {
      ...facts,
      pr: undefined,
      prUnknown: false,
      prMerged: localReview?.merged === true,
      ...await branchFacts(id, repo, heads),
      ...(localReview ? { localReview, ...(workspacePath ? localMergeRefusalFact(workspacePath, localReview) : {}) } : {}),
    };
  } catch (error) {
    console.warn(`[local-review] ${id}: git could not be read: ${error instanceof Error ? error.message : String(error)}`);
    return facts;
  }
}
