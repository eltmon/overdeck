/**
 * PAN-8314: the landing of each blocker, from what the dashboard already has: the settled pull request listing, the commit
 * ring of main, the tracker rows, the outlook of the close-out, and the local refs. It asks GitHub nothing and fetches
 * nothing. What cannot be answered gives no entry, and then only the closed ticket satisfies (`judgeBlockerLanding`).
 *
 * No entry either for an epic, a parked ticket, one that was reopened after its close-out, one that spans repositories,
 * and one on GitLab, of whose main Overdeck keeps no state.
 */
import type { CiStateView } from '@overdeck/contracts';

import { closeOutOutlook } from '../../../lib/cloister/close-out-outlook.js';
import { defaultGit, isAncestor, type GitRunner } from '../../../lib/cloister/factory-release-git.js';
import { createRefStoreMemo } from '../../../lib/git/ref-store-memo.js';
import { gitHubLocalState } from '../../../lib/github-state/local-state.js';
import { extractNumber } from '../../../lib/issue-id.js';
import { branchNamesIssue, closesIssue, finishesIssue, isPlanPullRequestBody, PICTURE_OR_RECORDING, saysPartOfIssue } from '../../../lib/issue-pr-reference.js';
import { judgeBlockerLanding, type BlockerFacts, type BlockerLanding } from '../../../lib/orders/blocker-landing.js';
import { LISTED_OPEN_CAP, mergeLandingTarget, type MergeLandingTarget } from '../../../lib/orders/merge-landing.js';
import { liveOrderIssueLookup } from '../../../lib/orders/resolver.js';
import type { OrderIssueLookup } from '../../../lib/orders/types.js';
import { gitHubRepoForListing } from '../../../lib/overdeck/github-listing-repos.js';
import { peekRepoPullRequests, type GhPrRow } from '../../../lib/overdeck/pr-listing.js';
import { resolveTrackerType } from '../../../lib/tracker-utils.js';
import { adoptedHomePullRequest } from '../../../lib/workspace-manager/issue-members.js';
import { ciViewOf } from './github-wait/sources.js';

export interface BlockerLandingDeps {
  issues: OrderIssueLookup;
  target: (issueId: string) => MergeLandingTarget | null;
  peekListing: (repoPath: string) => readonly GhPrRow[] | null;
  repositoryOf: (repoPath: string) => Promise<string | null>;
  ciView: (repository: string, branch: string) => CiStateView | null;
  /** The folder `.github/workflows` of the default branch: null without one, undefined when it is not known. */
  workflows: (repository: string) => string | null | undefined;
  /** What the automatic close-out found open. */
  hold: (issueId: string) => string | null;
  /** The ticket is on GitHub, so "Closes #n" means it. */
  isGitHubTicket: (issueId: string) => boolean;
  /** The pull request that Overdeck took over for the ticket. Its text does not name the ticket. */
  adoptedNumber: (issueId: string) => number | null;
  git: GitRunner;
}

const defaultDeps: BlockerLandingDeps = {
  issues: liveOrderIssueLookup,
  target: mergeLandingTarget,
  peekListing: peekRepoPullRequests,
  repositoryOf: gitHubRepoForListing,
  // Local, unlike `readCi`. The pulse's own state of main counts advisory checks, so it does not say "green" here.
  ciView: (repository, branch) => ciViewOf(repository, branch, undefined, null),
  workflows: (repository) => gitHubLocalState()?.defaultBranch(repository)?.value.workflows,
  hold: (issueId) => {
    const outlook = closeOutOutlook(issueId);
    return outlook?.status === 'held' && outlook.unfinished ? outlook.reason : null;
  },
  isGitHubTicket: (issueId) => resolveTrackerType(issueId) === 'github',
  adoptedNumber: adoptedHomePullRequest,
  git: defaultGit,
};

const GIT_TIMEOUT_MS = 15_000;
/** The ring can hold a commit that never reached main, so one green commit is not enough to ask about. */
const GREEN_COMMITS_ASKED = 3;
const KEPT_MAX = 5_000;

interface Ref { name: string; sha: string }
/** A commit on main that reverts others. `counts` is false when a later one reverted it. */
interface Revert { sha: string; number: number; at: number; counts: boolean; shas: string[]; numbers: number[] }

const originBranches = createRefStoreMemo<readonly Ref[] | null>({ keep: (refs) => refs !== null, everyOriginBranch: true });
const branchIsOpen = createRefStoreMemo<boolean | null>({ keep: (isOpen) => isOpen !== null, everyOriginBranch: true });
const mainReverts = createRefStoreMemo<readonly Revert[] | null>({ keep: (reverts) => reverts !== null });
/** Of two commits, so an answer never changes. One that git could not give is not kept. */
const contained = new Map<string, boolean>();
/** Merges that had a green main once. A later red belongs to a later change. */
const greenMerges = new Set<string>();

export function resetBlockerLandingsForTests(): void {
  for (const memo of [originBranches, branchIsOpen, mainReverts]) memo.clear();
  contained.clear();
  greenMerges.clear();
}

async function mainHas(repoPath: string, merge: string, commit: string, git: GitRunner): Promise<boolean> {
  if (merge === commit) return true;
  const key = `${merge} ${commit}`;
  const known = contained.get(key);
  if (known !== undefined) return known;
  const answer = await isAncestor(repoPath, merge, commit, git);
  if (answer === null) return false; // Git does not know one of them yet.
  if (contained.size >= KEPT_MAX) contained.clear();
  contained.set(key, answer);
  return answer;
}

/** The state of main for one merge commit. Red and green count only on a commit that has the merge in it. */
async function mainFor(target: MergeLandingTarget, repository: string | null, merge: string | null | undefined, deps: BlockerLandingDeps): Promise<BlockerFacts['main']> {
  if (!repository || !merge) return 'unknown';
  const key = `${repository.toLowerCase()}@${target.defaultBranch} ${merge}`;
  if (greenMerges.has(key)) return 'green';
  const view = deps.ciView(repository, target.defaultBranch);
  const verdict = view?.verdict ?? null;
  // A push alone starts a record, so one that knows no workflow and no result says nothing about whether main is checked.
  if ((view?.hasCiWorkflow ?? null) === null && !verdict && deps.workflows(repository) === null) return 'green';
  if (!view) return 'unknown';
  const isSuccess = verdict?.conclusion === 'success';
  // Without the CI workflow the ring names no green commits, and its verdict counts every workflow.
  if (view.hasCiWorkflow === false && !verdict) return 'unknown';
  const greens = view.hasCiWorkflow === false ? (isSuccess ? [verdict!.sha] : []) : view.greenCommits.slice(0, GREEN_COMMITS_ASKED);
  for (const commit of greens) {
    if (!await mainHas(target.repoPath, merge, commit, deps.git)) continue;
    if (greenMerges.size >= KEPT_MAX) greenMerges.clear();
    greenMerges.add(key);
    return 'green';
  }
  return verdict && !isSuccess && await mainHas(target.repoPath, merge, verdict.sha, deps.git) ? 'red' : 'checking';
}

const REVERT_GREP = 'This reverts commit [0-9a-f]{7,40}|Reverts [^ ]+#[0-9]+';

/** The reverts on the default branch, newest first. Null when git failed. */
async function readReverts({ repoPath, defaultBranch }: MergeLandingTarget, repository: string | null, git: GitRunner): Promise<readonly Revert[] | null> {
  const { stdout, code } = await git(
    ['log', `refs/remotes/origin/${defaultBranch}`, '--since=60.days', '-E', `--grep=${REVERT_GREP}`, '--format=%H%x1f%ct%x1f%B%x1e'], repoPath, GIT_TIMEOUT_MS,
  );
  if (code !== 0) return null;
  const reverts: Revert[] = [];
  for (const entry of stdout.split('\x1e')) {
    const [sha, at, body] = entry.trim().split('\x1f');
    if (!sha || !body) continue;
    const number = Number(/\(#(\d+)\)\s*$/.exec(body.split('\n')[0]!)?.[1] ?? Number.NaN);
    reverts.push({
      sha,
      number,
      counts: !reverts.some((later) => later.counts && isRevertedBy(later, { sha, number })),
      at: Number(at) * 1000,
      shas: [...body.matchAll(/This reverts commit ([0-9a-f]{7,40})\b/g)].map((match) => match[1]!),
      numbers: [...body.matchAll(/Reverts ([^\s#]+)#(\d+)/g)].filter((match) => match[1]!.toLowerCase() === repository?.toLowerCase()).map((match) => Number(match[2])),
    });
  }
  return reverts;
}

function isRevertedBy(revert: Revert, commit: { sha?: string | null | undefined; number?: number | undefined }): boolean {
  return revert.shas.some((sha) => commit.sha?.startsWith(sha) === true) || (commit.number !== undefined && revert.numbers.includes(commit.number));
}

/** Whether the pull request brought the revert in. With a merge commit, the revert is the last commit of its branch. */
const isCommitOf = (revert: Revert, row: GhPrRow): boolean => row.mergeCommit?.oid === revert.sha || row.headRefOid === revert.sha || row.number === revert.number;

/**
 * What the reverts on main leave of the merged pull requests of a ticket. A revert is often a pull request of the ticket
 * itself: GitHub names its branch `revert-1-feature/pan-1`. So a later merge brings the work back only when it finishes the
 * ticket, or when it reverts the revert. One pull request can revert the old work and bring the new.
 *
 * `rows` is the whole listing: a revert that came in with a merge commit was written before its pull request merged.
 */
function afterReverts(merged: readonly GhPrRow[], rows: readonly GhPrRow[], reverts: readonly Revert[], finishes: (row: GhPrRow) => boolean | null): { standing: readonly GhPrRow[]; takenBack: boolean } {
  const names = (revert: Revert, row: GhPrRow) => isRevertedBy(revert, { sha: row.mergeCommit?.oid, number: row.number });
  const counting = reverts.filter(({ counts }) => counts);
  const standing = merged.filter((row) => !counting.some((revert) => names(revert, row)));
  if (standing.length === merged.length) return { standing, takenBack: false };
  const isUndoneRevert = (row: GhPrRow) => reverts.some((revert) => !revert.counts && isCommitOf(revert, row));
  const last = counting.find((revert) => merged.some((row) => names(revert, row) && !isUndoneRevert(row)));
  const mergedAt = (row: GhPrRow | undefined) => Date.parse(row?.mergedAt ?? '');
  const lastAt = last && (mergedAt(rows.find((row) => row.mergedAt && isCommitOf(last, row))) || last.at);
  const isBack = standing.some((row) => (
    finishes(row) !== false && (!last || !lastAt || isCommitOf(last, row) || mergedAt(row) > lastAt)
  ));
  return { standing, takenBack: !isBack };
}

/** Every branch of `origin` as the last fetch or push left it. Null when git failed. */
async function readOriginBranches(repoPath: string, git: GitRunner): Promise<readonly Ref[] | null> {
  const { stdout, code } = await git(['for-each-ref', '--format=%(refname:lstrip=3) %(objectname)', 'refs/remotes/origin'], repoPath, GIT_TIMEOUT_MS);
  if (code !== 0) return null;
  return stdout.split('\n').flatMap((line) => {
    const [name, sha] = line.trim().split(' ');
    return name && sha ? [{ name, sha }] : [];
  });
}

/** A pushed branch of the ticket with commits that no merged pull request of it has; undefined when git could not say. */
async function openBranchOf(issueId: string, target: MergeLandingTarget, refs: readonly Ref[] | null, merged: readonly GhPrRow[], git: GitRunner): Promise<string | null | undefined> {
  if (!refs) return undefined;
  const id = issueId.toLowerCase();
  const heads = merged.flatMap(({ headRefOid }) => (headRefOid ? [headRefOid] : []));
  for (const { name, sha } of refs) {
    if (!name.toLowerCase().includes(id) || !branchNamesIssue(name, issueId) || heads.includes(sha)) continue;
    const isOpen = await branchIsOpen(target.repoPath, [name, sha, target.defaultBranch, ...heads].join(' '), async () => {
      if (name === `evidence/${id}`) {
        const { stdout, code } = await git(['ls-tree', '-r', '--name-only', sha], target.repoPath, GIT_TIMEOUT_MS);
        if (code !== 0) return null;
        const files = stdout.split('\n').filter(Boolean);
        if (files.length > 0 && files.every((file) => PICTURE_OR_RECORDING.test(file))) return false;
      }
      // A merged head whose branch is gone may be missing here; then its commits count as open.
      const { stdout, code } = await git(['rev-list', '--ignore-missing', '--count', sha, '--not', `refs/remotes/origin/${target.defaultBranch}`, ...heads], target.repoPath, GIT_TIMEOUT_MS);
      return code === 0 && /^\d+$/.test(stdout.trim()) ? stdout.trim() !== '0' : null;
    });
    if (isOpen === null) return undefined;
    if (isOpen) return name;
  }
  return null;
}

/** The pull requests of the ticket in the listing. The quick test comes first: a listing has hundreds of rows, and a backlog hundreds of blockers. */
function pullRequestsOf(issueId: string, target: MergeLandingTarget, rows: readonly GhPrRow[], isGitHubTicket: boolean): { merged: GhPrRow[]; open: GhPrRow | undefined } {
  const id = issueId.toLowerCase();
  const number = String(extractNumber(issueId) ?? id);
  const isOnBranch = ({ headRefName: branch }: GhPrRow) => branch !== undefined
    && (branch === target.sourceBranch || (branch.toLowerCase().includes(id) && branchNamesIssue(branch, issueId)));
  const says = ({ referenceLines: text }: GhPrRow, test: (text: string, issueId: string) => boolean) => typeof text === 'string' && text.includes(number) && test(text, issueId);
  const closes = (row: GhPrRow) => isGitHubTicket && says(row, closesIssue);
  return {
    merged: rows.filter((row) => row.mergedAt && row.baseRefName === target.defaultBranch && (isOnBranch(row) || closes(row)))
      .sort((a, b) => Date.parse(b.mergedAt!) - Date.parse(a.mergedAt!)),
    open: rows.find((row) => row.state?.toUpperCase() === 'OPEN' && (
      isOnBranch(row) || row.title?.toLowerCase().startsWith(`${id}:`) || closes(row) || says(row, saysPartOfIssue) || says(row, isPlanPullRequestBody)
    )),
  };
}

function finishes(row: GhPrRow, issueId: string, deps: BlockerLandingDeps): boolean | null {
  if (row.number !== undefined && row.number === deps.adoptedNumber(issueId)) return true;
  const text = row.referenceLines;
  if (typeof text !== 'string') return null;
  return deps.isGitHubTicket(issueId) ? finishesIssue(text, issueId) : isPlanPullRequestBody(text, issueId) && !saysPartOfIssue(text, issueId);
}

/** By upper-case id; no entry means that the closed rule applies. */
export async function readDashboardBlockerLandings(issueIds: readonly string[], overrides: Partial<BlockerLandingDeps> = {}): Promise<Map<string, BlockerLanding>> {
  const deps = { ...defaultDeps, ...overrides };
  const ids = [...new Set(issueIds.map((id) => id.toUpperCase()))];
  const issues = deps.issues(ids);
  // Asked once for all the blockers of a repository.
  const perRepository = <T>(read: (target: MergeLandingTarget) => Promise<T>) => {
    const reads = new Map<string, Promise<T>>();
    return (target: MergeLandingTarget): Promise<T> => {
      const key = `${target.repoPath}\0${target.defaultBranch}`;
      let pending = reads.get(key);
      if (!pending) reads.set(key, pending = read(target));
      return pending;
    };
  };
  const repositoryOf = perRepository(({ repoPath }) => deps.repositoryOf(repoPath));
  const branchesOf = perRepository(({ repoPath }) => originBranches(repoPath, 'origin-branches', () => readOriginBranches(repoPath, deps.git)));
  const revertsOf = perRepository(async (target) => {
    const repository = await repositoryOf(target);
    return mainReverts(target.repoPath, `reverts ${target.defaultBranch} ${repository}`, () => readReverts(target, repository, deps.git));
  });

  const landingOf = async (issueId: string): Promise<BlockerLanding | null> => {
    const issue = issues.get(issueId);
    if (!issue || issue.epic || issue.parked || (issue.open && issue.closedOut)) return null;
    const target = deps.target(issueId);
    if (!target || target.forge !== 'github') return null;
    const rows = deps.peekListing(target.repoPath);
    // At the cap the listing may be cut, and an open pull request of the ticket may be missing.
    if (!rows || rows.filter((row) => row.state?.toUpperCase() === 'OPEN').length >= LISTED_OPEN_CAP) return null;
    const { merged, open } = pullRequestsOf(issueId, target, rows, deps.isGitHubTicket(issueId));
    if (merged.length === 0) return null;
    const reverts = await revertsOf(target);
    if (!reverts) return null;
    const isFinishedBy = (row: GhPrRow) => finishes(row, issueId, deps);
    const { standing, takenBack } = afterReverts(merged, rows, reverts, isFinishedBy);
    const facts: BlockerFacts = {
      closed: !issue.open,
      merged: (takenBack ? merged : standing).map((row) => ({ number: row.number ?? 0, finishes: isFinishedBy(row) })),
      openPullRequest: open?.number ?? null,
      hold: deps.hold(issueId),
      takenBack,
      openBranch: null,
      main: 'unknown',
    };
    const soFar = judgeBlockerLanding(facts);
    // Only a blocker that nothing else holds needs its branches, and only one without an open branch needs main.
    if (soFar?.state !== 'main-unknown') return soFar;
    const openBranch = await openBranchOf(issueId, target, await branchesOf(target), merged, deps.git);
    if (openBranch !== null) return judgeBlockerLanding({ ...facts, openBranch });
    return judgeBlockerLanding({ ...facts, main: await mainFor(target, await repositoryOf(target), merged[0]!.mergeCommit?.oid, deps) });
  };

  const landings = await Promise.all(ids.map(async (id) => [id, await landingOf(id).catch(() => null)] as const));
  return new Map(landings.flatMap(([id, landing]) => (landing ? [[id, landing] as const] : [])));
}
