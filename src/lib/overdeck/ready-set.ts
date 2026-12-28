/**
 * The project's ready set (PAN-3917 FR-9): the open PRs that are approved,
 * green and mergeable, by issue. Batches are assembled from it and the merge
 * queue orders it.
 *
 * Moved out of `derived-issue-state.ts` (PAN-4753 WI-4) so the GitLab and
 * polyrepo readers can grow here without pushing that file past its size cap.
 * This module imports from `derived-issue-state.ts`, never the reverse; the
 * server adapter (`services/derived-issue-state.ts`) re-exports it.
 *
 * Three project shapes (PAN-3657, FR-8):
 *   - **GitHub monorepo**: the cached open `gh pr list` rows, judged on the
 *     row itself (review decision, check rollup, mergeability). A row with no
 *     review decision at all (a repo without branch protection) is judged by
 *     the PR's own facts instead, like a polyrepo GitHub member (PAN-5625).
 *     A failed reviews or identity read in those facts is an error, so the
 *     set is unavailable rather than missing the PR (PAN-6694).
 *   - **GitLab monorepo**: the cached MR listing (every open MR, recent merged). It has
 *     no approval and no pipeline (GitLab's list endpoint omits `approved` and
 *     `head_pipeline`), so each open, non-draft, conflict-free MR is judged by
 *     its own facts: `glab mr view` for the pipeline and mergeability, and the
 *     approvals endpoint for a named approver (`readGitLabMrFacts`), from the
 *     cache the derived state's MR read shares (`gitlab-mr-facts-cache.ts`,
 *     #5792). PAN-6908: it reads an MR again when its row changed, and spreads
 *     the reads, so after a restart the set is unavailable until each is read.
 *   - **Polyrepo**: every writable member repo, each with its own forge and
 *     branch prefix. An issue is ready when every open PR/MR for it, across
 *     the member repos, is ready. A GitHub member row is judged on its
 *     listing when the forge decided (`reviewDecision`); otherwise, since
 *     branch protection is usually off, by its own facts
 *     (`readGitHubMemberReadyFacts`: a forge decision, a trusted dated
 *     marker, or a standing review at head), cached per PR head for a
 *     minute (PAN-5638). A member that declares `ci: none` (PAN-5637, #6830)
 *     has its PRs' and MRs' `none` checks counted as passing; `red` and
 *     `pending` still block.
 *
 * A GitLab or polyrepo read that fails throws {@link ReadySetUnavailableError}.
 * It never reads as "not ready": the reconciler treats an empty ready set as
 * authoritative and would invalidate a live batch, so an outage must skip the
 * tick instead, and the queue route reports the project's error.
 */
import type { PrFacts } from '../cloister/pr-facts.js';
import { checksPass, withMemberCi } from '../cloister/member-ci.js';
import { createSettledTtlPromiseCache } from '../concurrency.js';
import type { ForgeType } from '../forge.js';
import { withDefaultGitHubCaller } from '../github-quota/caller-context.js';
import { resolveConfiguredRepos } from '../project-repos.js';
import { findProjectByPath, loadProjectsConfigSync, type ProjectConfig } from '../projects.js';
import { findContainingProject } from '../projects/path-containment.js';
import {
  forgeForProject,
  issueIdFromBranch,
  prFromGhRow,
  readRepoMergeRequests,
  type GlabMrRow,
  type LoadedPr,
} from './derived-issue-state.js';
import { withCiNone } from './github-member-prs.js';
import { type GhPrRow, readOpenRepoPullRequests, readRepoPullRequests } from './pr-listing.js';
import {
  _resetGitLabMrFactsCacheForTests,
  defaultGitLabMrFactsReader,
  readCachedGitLabMrFacts,
} from './gitlab-mr-facts-cache.js';
import { isPipelineMergeRequest } from './gitlab-mr-facts-schedule.js';
import { spanningHomeOf, spanningIssueHomes, spanningMemberRepos } from './spanning-issues.js';
import { isRallyId } from '../issue-id-pattern.js';

export { issueIdFromBranch };

/** One issue whose PR is ready to merge: approved, green, and mergeable. */
export interface ReadyIssue {
  readonly issueId: string;
  readonly title: string;
  readonly pr?: number;
}

/** A forge read the ready set depends on failed; the set is unknown, never empty. */
export class ReadySetUnavailableError extends Error {
  constructor(readonly repoPath: string, readonly detail: string) {
    super(`ready set unavailable for ${repoPath}: ${detail}`);
    this.name = 'ReadySetUnavailableError';
  }
}

/** One writable repo the ready set reads: the project itself, or a polyrepo member. */
export interface ReadySetRepo {
  readonly repoKey: string;
  readonly repoPath: string;
  readonly forge: ForgeType;
  /** The repo's issue-branch prefix (`feature/`). */
  readonly branchPrefix: string;
  /**
   * PAN-6983: a spanning issue's member repo lists exactly this branch for
   * this issue (`memberSourceBranch`), so an adopted PR on its own branch is
   * matched; set, it replaces the prefix match.
   */
  readonly issueBranch?: { readonly branch: string; readonly issueId: string };
  /** PAN-5637: the member declares `ci: none`; a PR or MR here with no checks passes (`checksPass`). */
  readonly ciNone?: boolean;
}

export interface ReadySetDeps {
  /** GitHub monorepo: the open PR rows (today's dep; a failed read is empty). */
  readonly listPullRequests?: (projectPath: string) => Promise<readonly GhPrRow[] | null>;
  /** A GitHub repo's open rows, null when the read failed. */
  readonly readOpenPullRequests?: (repoPath: string) => Promise<readonly GhPrRow[] | null>;
  /** A GitHub repo's rows of every state, null when the read failed. */
  readonly readAllPullRequests?: (repoPath: string) => Promise<readonly GhPrRow[] | null>;
  /** A GitLab repo's open (every page) and recently merged MR rows, null when the read failed. */
  readonly readMergeRequests?: (repoPath: string) => Promise<readonly GlabMrRow[] | null>;
  /** One GitLab MR's facts (view + approvals), read through the shared facts cache. */
  readonly gitlabMrFacts?: (issueId: string, row: GlabMrRow) => Promise<PrFacts>;
  /** One GitHub member PR's facts, a standing review of the head folded in (PAN-5638); cached per PR head here. */
  readonly githubPrFacts?: (issueId: string, row: GhPrRow) => Promise<PrFacts>;
  readonly projectConfig?: (projectPath: string) => ProjectConfig | null | undefined;
  readonly forgeOf?: (projectPath: string) => ForgeType;
  /**
   * PAN-6908: judge only these issues (upper-case ids), and read each GitLab
   * MR's facts now instead of from the shared cache. For a caller that merges
   * on the answer. A GitHub monorepo's set ignores it.
   */
  readonly freshFactsFor?: ReadonlySet<string>;
  /** A polyrepo project's writable member repos. */
  readonly memberRepos?: (projectPath: string, config: ProjectConfig) => readonly ReadySetRepo[];
  /** PAN-6944: the home key of a spanning issue, null for an ordinary one; throws on a bad record. */
  readonly spanningHome?: (issueId: string) => string | null;
  /** PAN-6944: every spanning issue with its home key, from the host membership records. */
  readonly spanningIssues?: () => Promise<ReadonlyArray<{ issueId: string; home: string }>>;
  /** PAN-6944: every member repo of a spanning issue, home first. */
  readonly spanningMemberRepos?: (issueId: string) => readonly ReadySetRepo[];
  /** PAN-6944: the registered project key whose checkout is `projectPath`. */
  readonly projectKeyOf?: (projectPath: string) => string | null;
}

/** A row reduced to what readiness needs, from either forge. */
interface IssueRow {
  readonly issueId: string;
  readonly title: string | null;
  readonly number: number;
  readonly merged: boolean;
  readonly ready: () => Promise<boolean>;
}

const MEMBER_FACTS_TTL_MS = 60_000;

/** Keyed `<repoPath>|<number>|<headRefOid>`: a push re-reads. A failed read is not kept. */
const githubPrFactsCache = createSettledTtlPromiseCache<string, PrFacts>(
  MEMBER_FACTS_TTL_MS,
  () => Date.now(),
  (facts) => (facts.error ? 0 : MEMBER_FACTS_TTL_MS),
);

/** Test seam. */
export function _resetReadySetCacheForTests(): void {
  _resetGitLabMrFactsCacheForTests();
  githubPrFactsCache.invalidate(undefined, { includeInFlight: true });
}

/** `<prefix><issue>` → the upper-cased issue id; anything else has none. */
export function issueIdForBranch(branch: string | undefined, prefix: string): string | null {
  if (!branch || !branch.toLowerCase().startsWith(prefix.toLowerCase())) return null;
  const rest = branch.slice(prefix.length);
  return isRallyId(rest) || /^[a-z]+-\d+$/i.test(rest) ? rest.toUpperCase() : null;
}

/** PAN-6983: the issue a listed branch carries in `repo`: its exact member branch when set, else `<prefix><issue>`. */
export function issueIdForRepoBranch(branch: string | undefined, repo: Pick<ReadySetRepo, 'branchPrefix' | 'issueBranch'>): string | null {
  if (!repo.issueBranch) return issueIdForBranch(branch, repo.branchPrefix);
  return branch !== undefined && branch.toLowerCase() === repo.issueBranch.branch.toLowerCase() ? repo.issueBranch.issueId.toUpperCase() : null;
}

const BRANCH_SENTINEL = 'ready-0';

/** A polyrepo project's configured writable member repos, with each one's forge and branch prefix. */
export function memberReposForProject(projectPath: string, config: ProjectConfig): ReadySetRepo[] {
  return resolveConfiguredRepos(config.name ?? '', projectPath, config, BRANCH_SENTINEL)
    .filter((repo) => repo.required)
    .map((repo) => ({
      repoKey: repo.repoKey,
      repoPath: repo.repoPath,
      forge: repo.forge,
      branchPrefix: repo.sourceBranch.slice(0, -BRANCH_SENTINEL.length),
      ...(repo.ciNone ? { ciNone: true } : {}),
    }));
}

async function defaultGithubPrFacts(issueId: string, row: GhPrRow): Promise<PrFacts> {
  const { previewMemberReadyFacts } = await import('../cloister/pr-facts-preview.js');
  return previewMemberReadyFacts(issueId, row.url ?? '');
}

/**
 * PAN-7396: the listing did not say what the checks are, for a PR that only
 * they keep out. Then the set is unknown: a set without it would end the batch
 * that holds it.
 */
function requireReadChecks(repoPath: string, row: GhPrRow, pr: LoadedPr): void {
  if (row.statusCheckRollup !== undefined || row.isDraft || pr.merged || pr.mergeable === false) return;
  if (pr.reviewState === 'changes-requested' || row.reviewDecision === 'REVIEW_REQUIRED') return;
  throw new ReadySetUnavailableError(repoPath, `the checks of PR #${pr.number} were not read yet`);
}

/**
 * Whether one open GitHub PR row is ready. The listing rules a row out, and
 * rules it in on a forge decision. With no decision (PAN-5638: no branch
 * protection, so a self-authored PR's verdict is a marker comment) the PR's
 * own facts decide, cached per PR head. A failed facts read throws. `pr` is
 * the row read with the repo's `ci: none` waiver (`withCiNone`).
 */
async function githubRowReady(
  { repoPath, ciNone }: Pick<ReadySetRepo, 'repoPath' | 'ciNone'>,
  issueId: string,
  row: GhPrRow,
  pr: LoadedPr,
  deps: ReadySetDeps,
): Promise<boolean> {
  requireReadChecks(repoPath, row, pr);
  if (row.isDraft || pr.checks !== 'green' || pr.mergeable !== true) return false;
  if (pr.reviewState === 'approved') return true;
  if (pr.reviewState === 'changes-requested') return false;
  const key = `${repoPath}|${pr.number}|${row.headRefOid ?? ''}`;
  const facts = await githubPrFactsCache(key, () => (deps.githubPrFacts ?? defaultGithubPrFacts)(issueId, row));
  // An unread approval is never an approval (C3): the set is unknown.
  if (facts.error) throw new ReadySetUnavailableError(repoPath, facts.error);
  // A push between the listing and the read: judge the new head next tick.
  if (facts.headSha && row.headRefOid && facts.headSha.toLowerCase() !== row.headRefOid.toLowerCase()) return false;
  // The facts read runs after the listing; require checks and mergeability
  // on the fresh read too, the same condition the listing gate above and
  // the GitLab path below both require (FR-9).
  return facts.open && !facts.draft && !facts.changesRequested && facts.approved
    && checksPass({ checks: facts.checks, ciNone }) && facts.mergeable === true;
}

/** One open member PR or MR as a listing reports it. */
export interface MemberPrRow {
  readonly number: number;
  readonly url: string | null;
  readonly headSha: string | null;
  readonly branch: string;
}

/**
 * PAN-5641: one open member PR or MR's facts, read the way the ready set reads
 * them and from the same caches, so a caller that judges a polyrepo
 * issue member by member (the merge-train board) agrees with the ready set and
 * costs no second forge read. GitHub: the PR's facts with a trusted standing
 * review of the head folded in. GitLab: the MR's view and approvals. Both are
 * marked `ciNone` when the member declares `ci: none`. Never throws; a failed
 * read sets `error`.
 */
export async function readMemberPrFacts(
  repo: Pick<ReadySetRepo, 'repoPath' | 'forge' | 'ciNone'>,
  issueId: string,
  row: MemberPrRow,
  deps: Pick<ReadySetDeps, 'githubPrFacts' | 'gitlabMrFacts'> = {},
): Promise<PrFacts> {
  if (repo.forge === 'gitlab') {
    const mr = { iid: row.number, web_url: row.url ?? undefined, sha: row.headSha ?? undefined, source_branch: row.branch };
    const facts = await readCachedGitLabMrFacts(repo.repoPath, issueId, mr, deps.gitlabMrFacts ?? defaultGitLabMrFactsReader);
    return withMemberCi(facts, repo);
  }
  const ghRow: GhPrRow = { number: row.number, url: row.url ?? undefined, headRefOid: row.headSha, headRefName: row.branch };
  const facts = await githubPrFactsCache(
    `${repo.repoPath}|${row.number}|${row.headSha ?? ''}`,
    () => (deps.githubPrFacts ?? defaultGithubPrFacts)(issueId, ghRow),
  );
  return withMemberCi(facts, repo);
}

async function githubRows(repo: ReadySetRepo, deps: ReadySetDeps, scope: 'open' | 'all'): Promise<IssueRow[]> {
  const read = scope === 'open'
    ? deps.readOpenPullRequests ?? readOpenRepoPullRequests
    : deps.readAllPullRequests ?? readRepoPullRequests;
  const rows = await read(repo.repoPath);
  if (rows === null) throw new ReadySetUnavailableError(repo.repoPath, 'the GitHub PR listing could not be read');
  return rows.flatMap((row) => {
    const issueId = issueIdForRepoBranch(row.headRefName, repo);
    const pr = issueId ? prFromGhRow(row) : null;
    if (!issueId || !pr) return [];
    const ready = () => githubRowReady(repo, issueId, row, withCiNone(pr, row, repo.ciNone), deps);
    return [{ issueId, title: row.title ?? null, number: pr.number, merged: pr.merged, ready }];
  });
}

/** PAN-6908: one GitLab MR's facts past the shared cache, for a caller that merges on them. */
async function readFreshGitLabMrFacts(issueId: string, row: GlabMrRow): Promise<PrFacts> {
  const { readGitLabMrFacts } = await import('../cloister/pr-facts.js');
  return withDefaultGitHubCaller('merge', () => readGitLabMrFacts(issueId, { ...row, source_branch: row.source_branch ?? '' }));
}

async function gitlabRows(repo: ReadySetRepo, deps: ReadySetDeps): Promise<IssueRow[]> {
  const rows = await (deps.readMergeRequests ?? readRepoMergeRequests)(repo.repoPath);
  if (rows === null) throw new ReadySetUnavailableError(repo.repoPath, 'the GitLab MR listing could not be read');
  const readFacts = deps.gitlabMrFacts ?? defaultGitLabMrFactsReader;
  return rows.flatMap((row) => {
    const issueId = issueIdForRepoBranch(row.source_branch, repo);
    const state = (row.state ?? '').toLowerCase();
    if (!issueId || typeof row.iid !== 'number' || (state !== 'opened' && state !== 'merged')) return [];
    const ready = async (): Promise<boolean> => {
      // The listing says enough to rule a row out, never to rule it in.
      if (state !== 'opened' || !isPipelineMergeRequest(row)) return false;
      // Shared with the derived state's MR read (#5792).
      const facts = deps.freshFactsFor
        ? await (deps.gitlabMrFacts ?? readFreshGitLabMrFacts)(issueId, row)
        : await readCachedGitLabMrFacts(repo.repoPath, issueId, row, readFacts);
      // An unread approval is never an approval (C3): the set is unknown.
      if (facts.error) throw new ReadySetUnavailableError(repo.repoPath, facts.error);
      return facts.open && !facts.draft && facts.approved
        && checksPass({ checks: facts.checks, ciNone: repo.ciNone }) && facts.mergeable === true;
    };
    return [{ issueId, title: row.title ?? null, number: row.iid, merged: state === 'merged', ready }];
  });
}

/** The repos the ready set reads, or null for a GitHub monorepo (today's path). */
function readySetRepos(projectPath: string, deps: ReadySetDeps): readonly ReadySetRepo[] | null {
  const config = (deps.projectConfig ?? findProjectByPath)(projectPath);
  if (config?.workspace?.type === 'polyrepo') {
    return (deps.memberRepos ?? memberReposForProject)(projectPath, config);
  }
  if ((deps.forgeOf ?? forgeForProject)(projectPath) === 'gitlab') {
    return [{ repoKey: config?.name ?? projectPath, repoPath: projectPath, forge: 'gitlab', branchPrefix: 'feature/' }];
  }
  return null;
}

/**
 * The project's ready set. GitHub monorepo: the same cached repo listing the
 * batch door uses, judged on approvals plus green checks plus forge
 * mergeability, and nothing else (FR-9, D3). GitLab and polyrepo: see the
 * module doc; a failed read throws {@link ReadySetUnavailableError}.
 */
export async function listReadyIssuesForProject(
  projectPath: string,
  deps: ReadySetDeps = {},
): Promise<ReadyIssue[]> {
  return withSpanningIssues(projectPath, await readyInProjectRepos(projectPath, deps), deps);
}

function projectKeyForPath(projectPath: string): string | null {
  return findContainingProject(loadProjectsConfigSync().projects, projectPath)?.[0] ?? null;
}

/**
 * PAN-6944: a spanning issue is never ready in a member project. Its home
 * lists it once, ready only when every outstanding PR across the members is
 * (a merged member is done), even after the home's own PR merged. An issue
 * whose membership cannot be read is never ready. Ordinary issues pass as is.
 */
async function withSpanningIssues(projectPath: string, ready: ReadyIssue[], deps: ReadySetDeps): Promise<ReadyIssue[]> {
  const homeOf = deps.spanningHome ?? spanningHomeOf;
  const ordinary: ReadyIssue[] = [];
  const listed: Array<{ issueId: string; home: string }> = [];
  let unreadable = false;
  for (const issue of ready) {
    let home: string | null;
    try {
      home = homeOf(issue.issueId);
    } catch {
      unreadable = true;
      continue;
    }
    if (home === null) ordinary.push(issue);
    else listed.push({ issueId: issue.issueId, home });
  }
  const records = await (deps.spanningIssues ?? spanningIssueHomes)();
  if (records.length === 0 && listed.length === 0 && !unreadable) return ready;
  const projectKey = (deps.projectKeyOf ?? projectKeyForPath)(projectPath);
  const homed = new Set([...listed, ...records].filter((entry) => entry.home === projectKey).map((entry) => entry.issueId));
  for (const issueId of homed) {
    let repos: readonly ReadySetRepo[];
    try {
      repos = (deps.spanningMemberRepos ?? spanningMemberRepos)(issueId);
    } catch {
      continue;
    }
    ordinary.push(...await readyAcrossRepos(repos, deps, issueId));
  }
  return ordinary;
}

async function readyInProjectRepos(projectPath: string, deps: ReadySetDeps): Promise<ReadyIssue[]> {
  const repos = readySetRepos(projectPath, deps);
  if (repos) return readyAcrossRepos(repos, deps);

  const rows = await (deps.listPullRequests ?? readOpenRepoPullRequests)(projectPath);
  if (rows === null) throw new ReadySetUnavailableError(projectPath, 'the GitHub PR listing could not be read');
  const ready: ReadyIssue[] = [];
  for (const row of rows) {
    if (row.isDraft) continue;
    const issueId = issueIdFromBranch(row.headRefName);
    if (!issueId) continue;
    const pr = prFromGhRow(row);
    if (!pr || pr.merged) continue;
    // #4066 review: this is the UAT train's candidate set, which is mostly
    // issues held for UAT. The auto-merge scheduler never runs the gate for a
    // held issue, so the gate's cached answer would empty the train; it keeps
    // the forge's own decision. It merges nothing: every merge asks the gate.
    // PAN-5625: a repo without branch protection reports no decision at all,
    // so a marker-approved PR never entered the set while the board and the
    // auto-merge scheduler (which read its facts) held it for a batch that
    // never came. Only such a row costs a facts read; a protected repo's
    // REVIEW_REQUIRED row does not.
    requireReadChecks(projectPath, row, pr);
    const isReady = (row.reviewDecision ?? '') === ''
      ? await githubRowReady({ repoPath: projectPath }, issueId, row, pr, deps)
      : pr.reviewState === 'approved' && pr.checks === 'green' && pr.mergeable === true;
    if (!isReady) continue;
    ready.push({ issueId, title: row.title ?? issueId, pr: pr.number });
  }
  return ready;
}

/**
 * Group open rows by issue across the repos; an issue is ready when every one
 * of its rows is. `only` (PAN-6944) judges that one issue and no other.
 */
async function readyAcrossRepos(repos: readonly ReadySetRepo[], deps: ReadySetDeps, only?: string): Promise<ReadyIssue[]> {
  const byIssue = new Map<string, IssueRow[]>();
  for (const repo of repos) {
    const rows = repo.forge === 'gitlab' ? await gitlabRows(repo, deps) : await githubRows(repo, deps, 'open');
    for (const row of rows) {
      if (row.merged || (deps.freshFactsFor && !deps.freshFactsFor.has(row.issueId))) continue;
      if (only && row.issueId !== only) continue;
      byIssue.set(row.issueId, [...(byIssue.get(row.issueId) ?? []), row]);
    }
  }
  const ready: ReadyIssue[] = [];
  for (const [issueId, rows] of byIssue) {
    let allReady = true;
    for (const row of rows) {
      if (!(await row.ready())) {
        allReady = false;
        break;
      }
    }
    if (allReady) ready.push({ issueId, title: rows[0]!.title ?? issueId, pr: rows[0]!.number });
  }
  return ready;
}

/**
 * Upper-case ids of the issues with a merged PR/MR on an issue branch in the
 * project's repos (any member repo, for a polyrepo), for the reconciler's
 * status reason (WI-3). A failed read throws.
 */
export async function mergedIssueIdsForProject(
  projectPath: string,
  deps: ReadySetDeps = {},
): Promise<Set<string>> {
  const repos = readySetRepos(projectPath, deps)
    ?? [{ repoKey: projectPath, repoPath: projectPath, forge: 'github' as const, branchPrefix: 'feature/' }];
  const ids = new Set<string>();
  for (const repo of repos) {
    const rows = repo.forge === 'gitlab' ? await gitlabRows(repo, deps) : await githubRows(repo, deps, 'all');
    for (const row of rows) if (row.merged) ids.add(row.issueId);
  }
  return ids;
}
