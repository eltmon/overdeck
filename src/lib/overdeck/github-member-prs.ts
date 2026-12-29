/**
 * A GitHub polyrepo issue's PR, read from its member repos (PAN-5791).
 *
 * A polyrepo project's root (botland) is a wrapper directory, not a git repo,
 * so the derived state's `gh pr list` there always failed and a BOT issue
 * never had a PR. This is the GitHub twin of `gitLabMrSources`,
 * `readMrWithGlab` and `loadGitLabPrsForIssues` (`gitlab-mr-listing.ts`): it
 * reads each GitHub member repo's listing once and applies the same rules
 * across them.
 *
 * A leaf of `derived-issue-state.ts`, which owns the row-to-PR mapping and
 * passes it in as {@link GitHubRowReaders}; this module must not import it.
 */
import type { DerivedPrChecksState } from '@overdeck/contracts';

import { findProjectByPath } from '../projects.js';
import { resolveProjectReposForIssue, type ResolvedProjectRepo } from '../project-repos.js';
import { combinedCheckNumbers } from './derived-pr-facts.js';
import { approvalHeads, type LoadedPr } from './gitlab-mr-listing.js';
import { type GhPrRow, isPartialListing, mayMissOpen, readMergedPullRequestForBranch, readRepoPullRequests } from './pr-listing.js';

/** How `derived-issue-state.ts` reads a `gh` listing row. */
export interface GitHubRowReaders {
  /** `prFromGhRow`. */
  readonly toPr: (row: GhPrRow) => LoadedPr | null;
  /** `choosePrForBranch`: the open PR on the branch, else its newest merged one. */
  readonly choose: (rows: readonly GhPrRow[], branch: string) => LoadedPr | null;
}

export interface GitHubMemberPrOptions {
  /** One member repo's listing; null when the read failed. `readRepoPullRequests` when omitted. */
  readonly readPullRequests?: (repoPath: string) => Promise<readonly GhPrRow[] | null>;
  /**
   * PAN-5310: ids (upper-case) whose merged PR is read one branch at a time
   * when no member listing has a PR for them: backfilled issues.
   */
  readonly mergedReadIds?: ReadonlySet<string>;
  /** The per-branch merged read; `readMergedPullRequestForBranch` when omitted. */
  readonly readMergedPullRequest?: (repoPath: string, branch: string) => Promise<GhPrRow | null>;
  readonly resolveRepos?: (issueId: string) => readonly ResolvedProjectRepo[] | null;
  /** Receives each issue without an answer because a member listing could not be read (PAN-7396). */
  readonly unread?: Set<string>;
}

/** True when the project is a polyrepo wrapper, whose root no forge can list. */
export function isPolyrepoProject(projectPath: string): boolean {
  return findProjectByPath(projectPath)?.workspace?.type === 'polyrepo';
}

/**
 * Where a polyrepo issue's GitHub PR may live: each member GitHub repo with
 * its own source branch, writable members first (the order
 * `gitLabReposInOrder` gives GitLab members). Never the wrapper root: the
 * fallback entry an empty `workspace.repos` resolves to is dropped.
 */
export function gitHubPrSources(
  issueId: string,
  projectPath: string,
  resolveRepos: (issueId: string) => readonly ResolvedProjectRepo[] | null = resolveProjectReposForIssue,
): Array<{ readonly repoPath: string; readonly branch: string; readonly ciNone?: boolean; readonly readOnly?: boolean }> {
  const github = (resolveRepos(issueId) ?? [])
    .filter((repo) => repo.forge === 'github' && repo.repoPath !== projectPath);
  return [...github.filter((repo) => repo.required), ...github.filter((repo) => !repo.required)].map((repo) => ({
    repoPath: repo.repoPath,
    branch: repo.sourceBranch,
    ...(repo.ciNone ? { ciNone: true } : {}),
    ...(repo.required ? {} : { readOnly: true }),
  }));
}

const CHECKS_RANK: Record<DerivedPrChecksState, number> = { green: 0, pending: 1, unknown: 2, red: 3 };

/**
 * The issue's open member PRs as one PR: the first one's identity, the worst
 * checks across them, and mergeable only when every one is (`combineOpenMrs`'
 * rule). A polyrepo issue is not green until every member PR is. Unlike a
 * GitLab listing row, a `gh` row carries the forge's review verdict, so the
 * review state is combined too: changes requested on any member wins, and the
 * issue is approved only when every member PR is. `openHeads` carries every
 * writable member's head (`approvalHeads`), because the merge gate's approval answer is kept per PR head
 * and the first member's answer says nothing about the others. `unread` (#6830):
 * a writable member's listing failed, so its PR's mergeability is unknown.
 */
function combineOpenPrs(open: ReadonlyArray<LoadedPr>, heads: LoadedPr['openHeads'], unread: boolean): LoadedPr {
  const checks = open.reduce<DerivedPrChecksState>((worst, next) => (CHECKS_RANK[next.checks] > CHECKS_RANK[worst] ? next.checks : worst), 'green');
  const mergeable = open.some((next) => next.mergeable === false)
    ? false
    : unread || open.some((next) => next.mergeable === null) ? null : true;
  const reviewState = open.find((next) => next.reviewState === 'changes-requested')?.reviewState
    ?? open.find((next) => next.reviewState !== 'approved')?.reviewState
    ?? 'approved';
  return { ...open[0]!, checks, mergeable, reviewState, openHeads: heads, ...combinedCheckNumbers(open) };
}

/**
 * The listing reads an empty rollup as `pending`. For a `ci: none` member, no
 * checks is the passing answer, as the merge-set gate reads it (PAN-5637).
 * The ready set and the approval refresher's listing read rows through it too
 * (#6830).
 */
export function withCiNone(pr: LoadedPr, row: GhPrRow | undefined, ciNone: boolean | undefined): LoadedPr {
  if (!ciNone || pr.merged || pr.checks !== 'pending') return pr;
  // Absent means that nobody read the checks, not that none ran (PAN-7396).
  return row?.statusCheckRollup?.length === 0 ? { ...pr, checks: 'green' } : pr;
}

/**
 * Resolve GitHub PRs for a batch of a polyrepo project's issues with one
 * listing read per unique member repo (in parallel), rows indexed by head
 * branch. `readMrWithGlab`'s rules: open PRs win over merged ones across
 * repos, and a member whose listing failed rules out the merged answer. An
 * unread member could hold the open PR, so a merged one alone is not proof
 * the issue merged, and deriving `merged` would refuse the retry of a merge
 * that stopped partway "Already merged" (review of PAN-5680). When another
 * member has an open PR, an unread writable member leaves the issue's
 * mergeability unknown, so it never derives `ready` (#6830).
 */
export async function loadGitHubMemberPrsForIssues(
  projectPath: string,
  issueIds: readonly string[],
  readers: GitHubRowReaders,
  options: GitHubMemberPrOptions = {},
): Promise<Map<string, LoadedPr>> {
  const out = new Map<string, LoadedPr>();
  const sourcesByIssue = new Map<string, ReturnType<typeof gitHubPrSources>>();
  const uniqueRepoPaths = new Set<string>();
  for (const raw of issueIds) {
    const issueId = raw.toUpperCase();
    if (sourcesByIssue.has(issueId)) continue;
    const sources = gitHubPrSources(issueId, projectPath, options.resolveRepos);
    sourcesByIssue.set(issueId, sources);
    for (const source of sources) uniqueRepoPaths.add(source.repoPath);
  }

  const readListing = options.readPullRequests ?? readRepoPullRequests;
  const indexedByRepo = new Map<string, Map<string, GhPrRow[]>>();
  const listed = new Map<string, readonly GhPrRow[]>();
  await Promise.all([...uniqueRepoPaths].map(async (repoPath) => {
    const rows = await readListing(repoPath);
    if (rows === null) return;
    listed.set(repoPath, rows);
    const byBranch = new Map<string, GhPrRow[]>();
    for (const row of rows) {
      if (!row.headRefName) continue;
      const bucket = byBranch.get(row.headRefName);
      if (bucket) bucket.push(row); else byBranch.set(row.headRefName, [row]);
    }
    indexedByRepo.set(repoPath, byBranch);
  }));

  const readMerged = options.readMergedPullRequest ?? readMergedPullRequestForBranch;
  for (const [issueId, sources] of sourcesByIssue) {
    let merged: LoadedPr | null = null;
    let unread = false;
    let unreadWritable = false;
    const open: LoadedPr[] = [];
    const heads: Array<Parameters<typeof approvalHeads>[0][number]> = [];
    for (const source of sources) {
      const byBranch = indexedByRepo.get(source.repoPath);
      // PAN-7902: a branch that nobody asked for is as unknown as a listing that failed.
      if (!byBranch || (!byBranch.has(source.branch) && mayMissOpen(listed.get(source.repoPath)!, source.branch))) {
        unread = true;
        if (!source.readOnly) unreadWritable = true;
        continue;
      }
      const rows = byBranch.get(source.branch) ?? [];
      const pr = readers.choose(rows, source.branch);
      if (!pr) continue;
      if (!pr.merged) {
        open.push(withCiNone(pr, rows.find((row) => row.number === pr.number), source.ciNone));
        heads.push({ pr, readOnly: source.readOnly });
      } else merged ??= pr;
    }
    if (open.length > 0) {
      out.set(issueId, combineOpenPrs(open, approvalHeads(heads), unreadWritable));
      continue;
    }
    if (unread) {
      options.unread?.add(issueId);
      continue;
    }
    if (!merged && options.mergedReadIds?.has(issueId)) {
      for (const source of sources) {
        const row = await readMerged(source.repoPath, source.branch);
        merged = row ? readers.toPr(row) : null;
        if (merged) break;
      }
    }
    if (merged) out.set(issueId, merged);
    else if (sources.some((source) => isPartialListing(listed.get(source.repoPath)!, source.branch))) options.unread?.add(issueId);
  }
  return out;
}
