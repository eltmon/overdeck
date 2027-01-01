/**
 * PAN-7616: what the board says about an open pull request besides its review state: approved at its head, checks
 * still to finish, and when the last one passed. All of it comes from rows that the listing or this machine's GitHub
 * state already holds, and from the workspace journal; nothing here asks GitHub.
 *
 * It is for display. The merge gate and the state `ready` never read it.
 */
import type { DerivedPrState } from '@overdeck/contracts';

import { type CheckRow, checksState } from '../ci/checks-rule.js';
import { readPipelineJournal } from '../cloister/pipeline-journal.js';
import { gitHubLocalState } from '../github-state/local-state.js';
import { findProjectByPath } from '../projects.js';
import type { LoadedPr } from './gitlab-mr-listing.js';

type TimedCheckRow = CheckRow & { completedAt?: string | null };
type CheckNumbers = Pick<DerivedPrState, 'checksLeft' | 'checksPassedAt'>;

/** `gh` prints year 1 for a check without an end. */
const NO_TIME_BEFORE = Date.UTC(1971, 0, 1);

/** When the last check of a commit passed (epoch ms). Undefined while they are not green, and when no row says when. */
export function checksPassedAt(rows: readonly TimedCheckRow[]): number | undefined {
  if (checksState(rows) !== 'green') return undefined;
  const ends = rows.map((row) => Date.parse(row.completedAt ?? '')).filter((ms) => ms > NO_TIME_BEFORE);
  return ends.length > 0 ? Math.max(...ends) : undefined;
}

/** How many checks of a commit have not finished. */
export function checksLeft(rows: readonly CheckRow[]): number {
  return rows.filter((row) => (row.status && row.status.toUpperCase() !== 'COMPLETED')
    || ['PENDING', 'EXPECTED'].includes((row.state ?? '').toUpperCase())).length;
}

/** Both numbers of a listing row; none when nobody read its checks. */
export function checkNumbers(rows: readonly TimedCheckRow[] | undefined): CheckNumbers {
  if (!rows) return {};
  const passedAt = checksPassedAt(rows);
  return { checksLeft: checksLeft(rows), ...(passedAt === undefined ? {} : { checksPassedAt: passedAt }) };
}

/** The numbers of several open pull requests of one issue: known only when they are known for each. */
export function combinedCheckNumbers(open: ReadonlyArray<CheckNumbers>): { checksLeft: number | undefined; checksPassedAt: number | undefined } {
  const left = open.flatMap((pr) => pr.checksLeft ?? []);
  const passed = open.flatMap((pr) => pr.checksPassedAt ?? []);
  return {
    checksLeft: left.length === open.length ? left.reduce((sum, next) => sum + next, 0) : undefined,
    checksPassedAt: open.length > 0 && passed.length === open.length ? Math.max(...passed) : undefined,
  };
}

/** A journaled head has 8 characters or more. */
function sameHead(journaled: unknown, head: string | null | undefined): boolean {
  return typeof journaled === 'string' && journaled.length >= 7 && !!head && head.toLowerCase().startsWith(journaled.toLowerCase());
}

/**
 * Whether the newest approval in the journal of `folder` is for the present head of the open pull request. The merge
 * gate keeps its own answer in memory, so after a restart only the journal knows. Never a reason to merge.
 */
export function journalApprovesHead(folder: string, pr: LoadedPr | null | undefined): boolean {
  if (!pr || pr.merged || pr.reviewState === 'changes-requested') return false;
  const entry = readPipelineJournal(folder).findLast(({ type }) => type === 'review.verdict' || type === 'review.approval-carried');
  if (!entry || (entry.type === 'review.verdict' && entry.data?.['verdict'] !== 'APPROVED')) return false;
  const approved = entry.data?.[entry.type === 'review.verdict' ? 'headSha' : 'to'];
  return (pr.openHeads ?? [pr]).every(({ headSha }) => sameHead(approved, headSha));
}

/** The pull request as a derived state carries it. The three facts of an approval are only on an open, approved one. */
export function derivedPr(pr: LoadedPr, approved: boolean): DerivedPrState {
  const openPrUrls = pr.openPrUrls ?? pr.openHeads?.map(({ url }) => url) ?? [];
  return {
    url: pr.url, number: pr.number, reviewState: pr.reviewState, checks: pr.checks, mergeable: pr.mergeable,
    ...(pr.merged ? { merged: true } : {}),
    ...(pr.isDraft ? { isDraft: true } : {}),
    ...(!pr.merged && openPrUrls.length > 1 ? { openPrUrls } : {}),
    ...(approved && !pr.merged ? {
      approvedAtHead: true as const,
      ...(pr.checksLeft === undefined ? {} : { checksLeft: pr.checksLeft }),
      ...(pr.checksPassedAt === undefined ? {} : { checksPassedAt: pr.checksPassedAt }),
    } : {}),
  };
}

/**
 * When the checks of a just merged branch passed, for its `merge.completed` entry: this machine forgets the rows of a
 * merged pull request soon. Empty when it is not known. Never throws.
 */
export function mergedChecksPassedAt(projectPath: string, branch: string): { checksPassedAt?: number } {
  try {
    const repository = findProjectByPath(projectPath)?.github_repo;
    const pr = repository ? gitHubLocalState()?.pullRequestByHead(repository, branch)?.value : undefined;
    const passedAt = pr ? checksPassedAt(pr.checkRows) : undefined;
    return passedAt === undefined ? {} : { checksPassedAt: passedAt };
  } catch {
    return {};
  }
}
