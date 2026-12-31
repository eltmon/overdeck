/**
 * PAN-7353: whether a prerequisite's merged pull request releases its
 * dependents before the close-out closes the tracker issue.
 *
 * PAN-8314: since then this alone is the rule only for GitLab ({@link releasesOnMerge}). A GitHub issue also needs a
 * green main, which `blocker-landing.ts` judges.
 *
 * An ordinary issue (no epic, one repository) releases them once a pull request
 * from its source branch is merged into the default branch and no other pull
 * request of the issue is open. A dependent's worktree is cut from
 * `origin/<default branch>`, so that merge is all it needs.
 *
 * Two reads: {@link peekMergeLanding} answers book reads from the last settled
 * PR listing and never waits; {@link readMergeLanding} answers the start door
 * live and complete.
 *
 * It must not import `resolver.ts`, `release-prereqs.ts` or
 * `overdeck/derived-issue-state.ts`: each would close an import cycle.
 */
import { detectIsEpic } from '../backlog/backlog-input.js';
import { hasParkedLabel } from '../backlog/pickup.js';
import type { CreateReviewArtifactResult, ForgeType } from '../forge.js';
import { branchNamesIssue } from '../issue-pr-reference.js';
import { readRepoMergeRequests, peekRepoMergeRequests } from '../overdeck/gitlab-mr-listing.js';
import { defaultGlabMrListingApi, fetchOpenMergeRequests, type GlabMrRow } from '../overdeck/gitlab-mr-rows.js';
import {
  peekRepoPullRequests,
  readEveryOpenPullRequest,
  readRepoPullRequests,
  type GhPrRow,
} from '../overdeck/pr-listing.js';
import { defaultBranchForRepo, resolveProjectReposForIssue } from '../project-repos.js';
import { getProjectSync } from '../projects.js';
import type { OrderIssueState } from './types.js';

const CLOSED_OUT_LABEL = 'closed-out';
const MERGED_LABELS = ['merged', 'verifying-on-main'];
/** The GitHub listing holds at most 100 open pull requests, so at 100 it may be incomplete. */
export const LISTED_OPEN_CAP = 100;

export type MergeLanding =
  | { state: 'merged'; number?: number }
  | { state: 'open-pr'; number: number; mergedNumber?: number }
  | { state: 'not-merged'; sourceBranch: string; defaultBranch: string }
  | { state: 'unreadable'; reason: string };

export interface MergeLandingTarget {
  repoPath: string;
  forge: ForgeType;
  sourceBranch: string;
  defaultBranch: string;
  /** `owner/repo` when the project declares one. */
  repository?: string;
}

export interface PrFact {
  number: number;
  branch: string;
  base: string;
  title: string;
  open: boolean;
  merged: boolean;
}

export interface MergeLandingDeps {
  /** The last settled listing, or null when none has settled. No I/O. */
  peekListing?: (target: MergeLandingTarget) => readonly PrFact[] | null;
  /** The shared, cached listing read that fills {@link MergeLandingDeps.peekListing}. */
  readListing?: (target: MergeLandingTarget) => Promise<unknown>;
  /** The merged pull request by branch; defaults to the forge adapter's `findMergedArtifact`. */
  findMerged?: (target: MergeLandingTarget) => Promise<CreateReviewArtifactResult | null>;
  /** Every open pull request of the repository, read now. Throws when not complete. */
  readOpen?: (target: MergeLandingTarget) => Promise<readonly PrFact[]>;
}

/**
 * Where the issue's merge is looked for, or null when the issue keeps the
 * tracker rule: it has no registered project, or it has more than one
 * repository (a spanning issue or a polyrepo project).
 */
export function mergeLandingTarget(issueId: string): MergeLandingTarget | null {
  const repos = resolveProjectReposForIssue(issueId);
  if (!repos || repos.length !== 1) return null;
  const repo = repos[0]!;
  if (repo.layout === 'members') return null;
  const project = getProjectSync(repo.projectKey);
  if (project?.workspace?.type === 'polyrepo') return null;
  const repository = repo.forge === 'gitlab' ? project?.gitlab_repo : project?.github_repo;
  return {
    repoPath: repo.repoPath,
    forge: repo.forge,
    sourceBranch: repo.sourceBranch,
    defaultBranch: defaultBranchForRepo(project, repo.repoPath),
    ...(repository ? { repository } : {}),
  };
}

/** PAN-8314: Overdeck keeps no state of a GitLab main, so there the merge alone releases the dependents. */
export function releasesOnMerge(issueId: string): boolean {
  try {
    return mergeLandingTarget(issueId)?.forge === 'gitlab';
  } catch {
    return false;
  }
}

/** The verdict from the pull requests read. An open one of the issue always wins. */
export function judgeMergeLanding(
  issueId: string,
  target: MergeLandingTarget,
  facts: readonly PrFact[],
): MergeLanding {
  const titlePrefix = `${issueId.toUpperCase()}:`;
  const merged = facts.find(
    (fact) => fact.merged && fact.branch === target.sourceBranch && fact.base === target.defaultBranch,
  );
  const open = facts.find((fact) => fact.open && (
    fact.branch === target.sourceBranch
    || branchNamesIssue(fact.branch, issueId)
    || fact.title.toUpperCase().startsWith(titlePrefix)
  ));
  if (open) {
    return { state: 'open-pr', number: open.number, ...(merged?.number ? { mergedNumber: merged.number } : {}) };
  }
  if (merged) return { state: 'merged', ...(merged.number ? { number: merged.number } : {}) };
  return { state: 'not-merged', sourceBranch: target.sourceBranch, defaultBranch: target.defaultBranch };
}

function githubFacts(rows: readonly GhPrRow[]): PrFact[] {
  return rows.flatMap((row) => (typeof row.number === 'number' && row.headRefName ? [{
    number: row.number,
    branch: row.headRefName,
    base: row.baseRefName ?? '',
    title: row.title ?? '',
    open: (row.state ?? '').toUpperCase() === 'OPEN',
    merged: Boolean(row.mergedAt),
  }] : []));
}

function gitlabFacts(rows: readonly GlabMrRow[]): PrFact[] {
  return rows.flatMap((row) => (typeof row.iid === 'number' && row.source_branch ? [{
    number: row.iid,
    branch: row.source_branch,
    base: row.target_branch ?? '',
    title: row.title ?? '',
    open: (row.state ?? '').toLowerCase() === 'opened',
    merged: (row.state ?? '').toLowerCase() === 'merged',
  }] : []));
}

function peekListedFacts(target: MergeLandingTarget): readonly PrFact[] | null {
  if (target.forge === 'gitlab') {
    const rows = peekRepoMergeRequests(target.repoPath);
    return rows ? gitlabFacts(rows) : null;
  }
  const rows = peekRepoPullRequests(target.repoPath);
  return rows ? githubFacts(rows) : null;
}

/** Both readers share one read in flight and keep a failure for a while, so polling cannot multiply requests. */
function readListedRows(target: MergeLandingTarget): Promise<unknown> {
  return target.forge === 'gitlab'
    ? readRepoMergeRequests(target.repoPath)
    : readRepoPullRequests(target.repoPath);
}

async function findMergedPullRequest(target: MergeLandingTarget): Promise<CreateReviewArtifactResult | null> {
  // Lazy: book reads import this module and never need the forge adapters.
  const { getForgeAdapter } = await import('../forge.js');
  return getForgeAdapter(target.forge).findMergedArtifact({
    sourceBranch: target.sourceBranch,
    targetBranch: target.defaultBranch,
    cwd: target.repoPath,
    repository: target.repository,
  });
}

async function readEveryOpenFact(target: MergeLandingTarget): Promise<readonly PrFact[]> {
  if (target.forge === 'gitlab') {
    return gitlabFacts(await fetchOpenMergeRequests((query) => defaultGlabMrListingApi(target.repoPath, query)));
  }
  return githubFacts(await readEveryOpenPullRequest(target.repoPath));
}

/**
 * Issues proven merged in this process, with the target of the proof. The
 * closed listing holds 100 rows, so a merge leaves it while the issue is still
 * open.
 */
const provenMerged = new Map<string, string>();

function proofKey(target: MergeLandingTarget): string {
  return `${target.repoPath}\0${target.sourceBranch}\0${target.defaultBranch}`;
}

/** Test seam: no production caller; tests reset the merged memo between cases. */
export function resetMergeLandingMemoForTests(): void {
  provenMerged.clear();
}

/**
 * The book-read answer, from the last settled listing. Null means "no answer
 * here": the issue keeps the tracker rule. It never waits for the forge; with
 * no settled listing it starts one read in the background.
 */
export function peekMergeLanding(issueId: string, deps: MergeLandingDeps = {}): MergeLanding | null {
  try {
    const target = mergeLandingTarget(issueId);
    if (!target) return null;
    const facts = (deps.peekListing ?? peekListedFacts)(target);
    if (!facts) {
      void (deps.readListing ?? readListedRows)(target).catch(() => undefined);
      return null;
    }
    if (facts.filter((fact) => fact.open).length >= LISTED_OPEN_CAP) return null;
    const verdict = judgeMergeLanding(issueId, target, facts);
    const id = issueId.toUpperCase();
    if (verdict.state === 'merged') provenMerged.set(id, proofKey(target));
    else if (verdict.state === 'not-merged' && provenMerged.get(id) === proofKey(target)) return { state: 'merged' };
    return verdict;
  } catch {
    return null;
  }
}

/**
 * The start door's answer, read live: the merged pull request by branch, then
 * every open pull request, so one opened in between is still seen. Null means
 * the issue keeps the tracker rule. A failed read is `unreadable`, never a
 * release.
 */
export async function readMergeLanding(issueId: string, deps: MergeLandingDeps = {}): Promise<MergeLanding | null> {
  try {
    const target = mergeLandingTarget(issueId);
    if (!target) return null;
    const hit = await (deps.findMerged ?? findMergedPullRequest)(target);
    const facts = [...await (deps.readOpen ?? readEveryOpenFact)(target)];
    if (hit && hit.isCrossRepository !== true) {
      facts.push({
        number: Number(hit.id) || 0,
        branch: target.sourceBranch,
        base: target.defaultBranch,
        title: '',
        open: false,
        merged: true,
      });
    }
    const verdict = judgeMergeLanding(issueId, target, facts);
    if (verdict.state === 'merged') provenMerged.set(issueId.toUpperCase(), proofKey(target));
    return verdict;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { state: 'unreadable', reason: message.split('\n')[0]!.trim() };
  }
}

/** The order-rule row for one tracker issue. Every optional field is left out when false. */
export function orderIssueStateOf(issue: {
  issue: string;
  open: boolean;
  labels: readonly string[];
  /** The project's `.pan/parked.md` parks it: `isListedAsParked` (PAN-7962). */
  parkedListed: boolean;
  title: string;
  /** The tracker says that the issue was closed without its work (PAN-7627). */
  closedWithoutWork?: boolean;
}): OrderIssueState {
  const labels = issue.labels.map((label) => label.toLowerCase());
  const closedOut = labels.includes(CLOSED_OUT_LABEL);
  return {
    issue: issue.issue,
    open: issue.open,
    parked: hasParkedLabel(labels) || issue.parkedListed,
    ...(detectIsEpic(issue.title, labels) ? { epic: true as const } : {}),
    ...(closedOut ? { closedOut: true as const } : {}),
    // The close-out proved the merge, so it wins over the close reason.
    ...(!issue.open && issue.closedWithoutWork && !closedOut ? { abandoned: true as const } : {}),
    ...(issue.open && MERGED_LABELS.some((label) => labels.includes(label)) ? { mergedLabel: true as const } : {}),
  };
}
