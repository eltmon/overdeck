/**
 * The project's open PR/MR rows by member repo (PAN-5789), polyrepo-aware.
 *
 * A polyrepo project's root (MYN, Auricle, botland) is a wrapper directory,
 * not a git repo: `listOpenPullRequestsForProject` and the Flywheel strike
 * lookup ran `glab`/`gh` there and always failed. This module reads each
 * writable member repo with its own forge instead — the same repos the ready
 * set reads (`memberReposForProject`) — and never the polyrepo root itself.
 * PAN-5791: `readProjectGitHubRows` gives the callers that need raw `gh` rows
 * (PR sync, substrate stats, the auto-merge policy route) the same rule.
 *
 * This module imports from `ready-set.ts`, `derived-issue-state.ts`,
 * `gitlab-mr-listing.ts` and `pr-listing.ts`; neither of the first two may
 * import this module back.
 */
import type { ForgeType } from '../forge.js';
import { findProjectByPath, type ProjectConfig } from '../projects.js';
import { forgeForProject, prFromGhRow } from './derived-issue-state.js';
import { type GlabMrRow, type LoadedPr, mrFromGlabRow, readRepoMergeRequests } from './gitlab-mr-listing.js';
import { withCiNone } from './github-member-prs.js';
import { type GhPrRow, readOpenRepoPullRequests, readRepoPullRequests } from './pr-listing.js';
import { issueIdForBranch, memberReposForProject, type ReadySetRepo } from './ready-set.js';

/** One open or recently-merged PR/MR in a project's listing, tagged with its member repo. */
export interface ProjectPrRow {
  readonly repo: ReadySetRepo;
  readonly branch: string | undefined;
  readonly draft: boolean;
  readonly pr: LoadedPr;
  /** #5792: a GitLab member's raw listing row, which its own facts read needs. */
  readonly glabRow?: GlabMrRow;
}

/** One open, non-draft PR/MR by issue, with the member repo it came from. */
export interface OpenProjectPr {
  readonly issueId: string;
  readonly pr: LoadedPr;
  readonly repo: ReadySetRepo;
  /** Set for a GitLab MR: its listing row carries no approval or pipeline (#5792). */
  readonly glabRow?: GlabMrRow;
}

export interface ProjectPrListingDeps {
  readonly projectConfig?: (projectPath: string) => ProjectConfig | null | undefined;
  readonly forgeOf?: (projectPath: string) => ForgeType;
  /** A polyrepo project's writable member repos; `memberReposForProject` when omitted. */
  readonly memberRepos?: (projectPath: string, config: ProjectConfig) => readonly ReadySetRepo[];
  readonly readMergeRequests?: (repoPath: string) => Promise<readonly GlabMrRow[] | null>;
  readonly readOpenPullRequests?: (repoPath: string) => Promise<readonly GhPrRow[] | null>;
  readonly readAllPullRequests?: (repoPath: string) => Promise<readonly GhPrRow[] | null>;
}

export interface ProjectPrListingOptions {
  /** Read only member repos on these forges; every forge when omitted. */
  readonly forges?: readonly ForgeType[];
}

/**
 * The repos a project's PR/MR listing reads: a polyrepo project's writable
 * member repos, minus the empty-`workspace.repos` fallback entry that names
 * the (non-git) project root itself; otherwise the project path as its own
 * single repo.
 */
export function projectListingRepos(
  projectPath: string,
  deps: ProjectPrListingDeps = {},
): readonly ReadySetRepo[] {
  const config = (deps.projectConfig ?? findProjectByPath)(projectPath);
  if (config?.workspace?.type === 'polyrepo') {
    return (deps.memberRepos ?? memberReposForProject)(projectPath, config)
      .filter((repo) => repo.repoPath !== projectPath);
  }
  return [{
    repoKey: config?.name ?? projectPath,
    repoPath: projectPath,
    forge: (deps.forgeOf ?? forgeForProject)(projectPath),
    branchPrefix: 'feature/',
  }];
}

/**
 * The project's PR/MR rows across its listing repos: GitLab members read
 * with `readMergeRequests`, GitHub members with `readOpenPullRequests`
 * (`scope: 'open'`) or `readAllPullRequests` (`scope: 'all'`). A member whose
 * reader returns null contributes nothing — never throws. `'open'` drops
 * merged rows; `'all'` keeps them. A `ci: none` GitHub member's PR with no
 * checks reads `green` (`withCiNone`, #6830).
 */
export async function listProjectPullRequests(
  projectPath: string,
  scope: 'open' | 'all',
  deps: ProjectPrListingDeps = {},
  options: ProjectPrListingOptions = {},
): Promise<ProjectPrRow[]> {
  const repos = projectListingRepos(projectPath, deps)
    .filter((repo) => !options.forges || options.forges.includes(repo.forge));
  const out: ProjectPrRow[] = [];
  for (const repo of repos) {
    if (repo.forge === 'gitlab') {
      const rows = await (deps.readMergeRequests ?? readRepoMergeRequests)(repo.repoPath);
      if (rows === null) continue;
      for (const row of rows) {
        const pr = mrFromGlabRow(row);
        if (!pr || (scope === 'open' && pr.merged)) continue;
        out.push({ repo, branch: row.source_branch, draft: row.draft === true, pr, glabRow: row });
      }
    } else {
      const read = scope === 'open'
        ? (deps.readOpenPullRequests ?? readOpenRepoPullRequests)
        : (deps.readAllPullRequests ?? readRepoPullRequests);
      const rows = await read(repo.repoPath);
      if (rows === null) continue;
      for (const row of rows) {
        const pr = prFromGhRow(row);
        if (!pr || (scope === 'open' && pr.merged)) continue;
        out.push({ repo, branch: row.headRefName, draft: row.isDraft === true, pr: withCiNone(pr, row, repo.ciNone) });
      }
    }
  }
  return out;
}

/**
 * PAN-5791: the project's raw GitHub listing rows, read with `read` at each
 * GitHub listing repo (`projectListingRepos`) and never at a polyrepo wrapper
 * root, where `gh` always fails. Null when any repo's read answered null, so
 * a caller that backs off can tell "failed" from "no PRs". A project with no
 * GitHub repo reads nothing and answers an empty list.
 */
export async function readProjectGitHubRows(
  projectPath: string,
  read: (repoPath: string) => Promise<readonly GhPrRow[] | null>,
  deps: ProjectPrListingDeps = {},
): Promise<readonly GhPrRow[] | null> {
  const repos = projectListingRepos(projectPath, deps).filter((repo) => repo.forge === 'github');
  const listings = await Promise.all(repos.map((repo) => read(repo.repoPath)));
  const rows: GhPrRow[] = [];
  for (const listing of listings) {
    if (listing === null) return null;
    rows.push(...listing);
  }
  return rows;
}

/**
 * PAN-4597 (PAN-5789 WI-2): the project's open, non-draft PRs/MRs by issue,
 * read from the member repos' own listings (never the polyrepo root), so the
 * approval refresher sees exactly the heads the board looks up. No per-issue
 * dedup: an issue with an open PR/MR in more than one member repo reports
 * once per repo, in repo order — the refresher judges each member
 * row on its own, a GitHub one by its own URL (PAN-5794).
 */
export async function listOpenPullRequestsForProject(
  projectPath: string,
  deps: ProjectPrListingDeps = {},
  options: ProjectPrListingOptions = {},
): Promise<OpenProjectPr[]> {
  const rows = await listProjectPullRequests(projectPath, 'open', deps, options);
  const open: OpenProjectPr[] = [];
  for (const row of rows) {
    if (row.draft) continue;
    const issueId = issueIdForBranch(row.branch, row.repo.branchPrefix);
    if (issueId) open.push({ issueId, pr: row.pr, repo: row.repo, ...(row.glabRow ? { glabRow: row.glabRow } : {}) });
  }
  return open;
}
