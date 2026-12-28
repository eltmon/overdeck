/**
 * PAN-7749: how long GitHub's word stands that a branch has no merged pull request. For showing states only: whatever
 * merges, closes or deletes asks GitHub itself.
 *
 * It ends with the first of these: the ticket changes, the branch gets a new commit, the pull request of this very branch
 * merges, or 24 hours are over. What merged is read from the local GitHub state, without a question. A merge that somebody
 * pushed to main without a pull request is not in there; the 24 hours are for it. Their end says nothing new, so it waits
 * until the 5 minutes of a start are over, in which there are few places for looks.
 */
import { isRepositoryDeferred } from '../github-state/deferred.js';
import { gitHubLocalState, type LocalPullRequest } from '../github-state/local-state.js';
import { FIRST_FINISHED_PAGE } from '../github-state/pulse.js';
import { serverGitHubBudget } from '../github-quota/budget-link.js';
import { firstAnswer } from '../network/first-answer.js';
import { readFeatureBranchCached } from './feature-branch-cache.js';
import { gitHubRepoForListing } from './github-listing-repos.js';
import { rowFromLocal } from './pr-listing-local.js';
import type { GhPrRow } from './pr-row.js';

export const NO_MERGED_STANDS_MS = 24 * 60 * 60_000;

/** The branch as it was when GitHub was asked. Null: not known then. */
export interface BranchThen { at: number; repository: string | null; ticket: string | null; head: string | null }
/** `row` is what a merged pull request is kept under. An earlier version reads this as "ask". */
export interface NoMerged extends BranchThen { row: null }
/** When the ticket changed last; null while no list holds it. */
export type TicketChangedAt = (issueId: string) => string | null;

/** Read before GitHub is asked: what changes during the question ends the answer. */
export async function branchNow(projectPath: string, branch: string, ticketChangedAt: TicketChangedAt): Promise<BranchThen> {
  const at = Date.now();
  const [repository, state] = await Promise.all([
    gitHubRepoForListing(projectPath).catch(() => null),
    readFeatureBranchCached(projectPath, branch).catch(() => null),
  ]);
  return {
    at, repository, ticket: ticketChangedAt(branch.replace(/^feature\//, '')),
    head: state ? `${state.committedAt ?? '?'} ${state.aheadOfMain}` : null,
  };
}

const isOld = (at: number, now: number): boolean => now - at >= NO_MERGED_STANDS_MS && serverGitHubBudget()?.period(now) !== 0;
/** A branch that was not here when GitHub was asked, or not readable, and holds a commit from after that. */
const isNewerHead = (none: NoMerged, head: string | null): boolean => none.head === null && head !== null && Date.parse(head.split(' ')[0]!) > none.at;
const differ = (then: string | null, now: string | null): boolean => then !== null && now !== null && then !== now;

/** The first pulse brings the ones that changed last, and each later one what is new. With fewer there are no older ones. */
function reachesBackTo(at: number, finished: readonly LocalPullRequest[]): boolean {
  const changed = finished.map((pr) => Date.parse(pr.updatedAt ?? '') || Number.POSITIVE_INFINITY).sort((a, b) => b - a);
  return changed.length < FIRST_FINISHED_PAGE || changed[FIRST_FINISHED_PAGE - 1]! <= at;
}

/**
 * Null: ask GitHub again. Else the pull request that merged since, or the answer as it stands, with what was not known
 * before. `isKept`: from before the last start, so without the local state nobody knows whether it still holds.
 * It stands all the same while the repository waits for its turn there (PAN-7683).
 */
export async function lookAtNoMerged(
  none: NoMerged, isKept: boolean, projectPath: string, branch: string, ticketChangedAt: TicketChangedAt,
): Promise<{ row: GhPrRow } | NoMerged | null> {
  const first = isKept ? firstAnswer('api.github.com') : null;
  if (first) await first;
  const now = await branchNow(projectPath, branch, ticketChangedAt);
  const finished = now.repository === null ? null : gitHubLocalState()?.finishedPullRequests(now.repository) ?? null;
  if (!finished || now.repository === null) {
    const isTurnToCome = now.repository !== null && now.repository === none.repository && isRepositoryDeferred(now.repository);
    return isKept && !isTurnToCome ? null : none;
  }
  if (now.repository !== none.repository) return null;
  const merged = finished.value.find((pr) => pr.state === 'merged' && !pr.fromFork && pr.headBranch?.toLowerCase() === branch.toLowerCase());
  if (merged) return { row: rowFromLocal(now.repository, merged) };
  if (isOld(none.at, now.at) || differ(none.ticket, now.ticket) || differ(none.head, now.head) || isNewerHead(none, now.head) || !reachesBackTo(none.at, finished.value)) return null;
  const isMoreKnown = (none.ticket === null && now.ticket !== null) || (none.head === null && now.head !== null);
  return isMoreKnown ? { ...none, ticket: none.ticket ?? now.ticket, head: none.head ?? now.head } : none;
}
