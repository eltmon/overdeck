/**
 * PAN-7259: what says a GitHub issue is not finished although a pull request of
 * it merged. The automatic close-out waits on every hold; `pan close` prints
 * them as warnings.
 *
 * - `partial`: no merged pull request finishes the issue. One does when GitHub
 *   links it by a closing reference, or when it is the pull request Overdeck
 *   opened for the issue's plan. "Part of #n" never does, and neither does one
 *   that merged before the issue was last reopened. An issue with
 *   registered member projects is exempt: its member set says when it is
 *   complete, and the merge read already waits for every member (PAN-7123).
 * - `open-pr`: another pull request of the issue is open.
 * - `open-branch`: a pushed branch of the issue has commits that no merged pull
 *   request holds. Squash merges leave a merged branch ahead of main for good,
 *   so "ahead of main" alone says nothing (PAN-7130).
 * - `unreadable`: one of these reads failed. A failed read is never an answer.
 */
import { backgroundExecFile } from '../background-exec.js';
import { hostGitEnv } from '../git/folder-git.js';
import { runGh } from '../github-quota/run-gh.js';
import { branchNamesIssue, isPlanPullRequestBody, saysPartOfIssue } from '../issue-pr-reference.js';
import { gitHubRepoForListing } from '../overdeck/github-listing-repos.js';
import { ownRepositoryRows } from '../pr-head-repository.js';
import { resolveProjectReposForIssue } from '../project-repos.js';
import { hasRegisteredMembers, reviewBranchFor } from '../workspace-manager/issue-members.js';
import { listClosingPullRequests, type ClosingPullRequestRef } from './dod-closing-pr.js';
import type { LifecycleContext } from './types.js';

export interface CloseOutHold {
  kind: 'partial' | 'open-pr' | 'open-branch' | 'unreadable';
  /** One sentence for the operator, naming the pull request or branch. */
  text: string;
}

export interface IssueRepository {
  /** `owner/repo` on GitHub. */
  slug: string;
  /** The checkout whose `origin` is that repository. */
  path: string;
}

export interface CloseOutHoldDeps {
  gh: (args: string[]) => Promise<string>;
  listClosingPullRequests: (github: NonNullable<LifecycleContext['github']>) => Promise<ClosingPullRequestRef[]>;
  /** When the issue was last reopened (epoch ms), or null. */
  readReopenedAt: (github: NonNullable<LifecycleContext['github']>) => Promise<number | null>;
  /** `git ls-remote --heads origin <pattern>` in the checkout. */
  listRemoteBranches: (repoPath: string, pattern: string) => Promise<string>;
  repositories: (ctx: LifecycleContext) => Promise<IssueRepository[]>;
  hasRegisteredMembers: (issueId: string) => boolean;
  /** The issue's own branch: `feature/<issue>`, or an external review worktree's. */
  issueBranch: (issueId: string) => string;
}

async function defaultRepositories(ctx: LifecycleContext): Promise<IssueRepository[]> {
  const home = ctx.github ? { slug: `${ctx.github.owner}/${ctx.github.repo}`, path: ctx.projectPath } : null;
  const repos = (resolveProjectReposForIssue(ctx.issueId) ?? []).filter((repo) => repo.forge === 'github');
  if (repos.length <= 1) return home ? [{ ...home, path: repos[0]?.repoPath ?? home.path }] : [];
  const found = await Promise.all(repos.map(async (repo) => ({ slug: await gitHubRepoForListing(repo.repoPath), path: repo.repoPath })));
  return found.filter((repo): repo is IssueRepository => repo.slug !== null);
}

const REOPENED_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { issue(number: $number) {
    timelineItems(last: 1, itemTypes: [REOPENED_EVENT]) { nodes { ... on ReopenedEvent { createdAt } } }
  } }
}`;

const defaultDeps: CloseOutHoldDeps = {
  gh: async (args) => (await runGh(args, { fallbackCaller: 'close-out', timeout: 20_000, maxBuffer: 16 * 1024 * 1024 })).stdout,
  listClosingPullRequests,
  readReopenedAt: async ({ owner, repo, number }) => {
    const stdout = await defaultDeps.gh(['api', 'graphql', '-f', `query=${REOPENED_QUERY}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${number}`]);
    const nodes = JSON.parse(stdout)?.data?.repository?.issue?.timelineItems?.nodes;
    if (!Array.isArray(nodes)) throw new Error('the issue history could not be read');
    const at = Date.parse(nodes[0]?.createdAt ?? '');
    return Number.isFinite(at) ? at : null;
  },
  listRemoteBranches: async (repoPath, pattern) => {
    const env = await hostGitEnv(repoPath);
    const { stdout } = await backgroundExecFile('git', ['ls-remote', '--heads', 'origin', pattern], { cwd: repoPath, timeout: 30_000, ...(env ? { env } : {}) });
    return stdout;
  },
  repositories: defaultRepositories,
  hasRegisteredMembers,
  issueBranch: reviewBranchFor,
};

interface PullRequestText {
  number: number;
  title: string;
  body: string;
  headRefName: string;
  mergedAt?: string | null;
  isCrossRepository?: boolean;
}

async function listPullRequests(slug: string, filter: string[], deps: CloseOutHoldDeps): Promise<PullRequestText[]> {
  const stdout = await deps.gh(['pr', 'list', '--repo', slug, ...filter, '--limit', '100', '--json', 'number,title,body,headRefName,mergedAt,isCrossRepository']);
  return ownRepositoryRows(JSON.parse(stdout) as PullRequestText[]);
}

/** Whether the commit reached its target through a merged pull request, squashed or not. */
export async function commitIsMerged(slug: string, sha: string, gh: CloseOutHoldDeps['gh'] = defaultDeps.gh): Promise<boolean> {
  const merged = JSON.parse(await gh(['pr', 'list', '--repo', slug, '--state', 'merged', '--search', sha, '--json', 'number'])) as unknown[];
  if (merged.length > 0) return true;
  // A commit that was pushed to the default branch without a pull request.
  let ahead: string;
  try {
    ahead = (await gh(['api', `repos/${slug}/compare/HEAD...${sha}`, '--jq', '.ahead_by'])).trim();
  } catch (error) {
    // GitHub does not know a commit that was never pushed.
    if (/HTTP 404/.test(`${(error as { stderr?: unknown }).stderr ?? ''} ${String(error)}`)) return false;
    throw error;
  }
  if (!/^\d+$/.test(ahead)) throw new Error(`GitHub did not compare ${sha.slice(0, 8)} with the default branch`);
  return ahead === '0';
}

async function partialHold(ctx: LifecycleContext, repositories: IssueRepository[], deps: CloseOutHoldDeps): Promise<CloseOutHold[]> {
  const { github, issueId } = ctx;
  if (!github || deps.hasRegisteredMembers(issueId)) return [];
  const reopenedAt = await deps.readReopenedAt(github);
  const counts = (pr: { mergedAt?: string | null }) => reopenedAt === null || Date.parse(pr.mergedAt ?? '') > reopenedAt;
  if ((await deps.listClosingPullRequests(github)).some((ref) => ref.state === 'MERGED' && counts(ref))) return [];
  const own: PullRequestText[] = [];
  for (const { slug } of repositories) {
    own.push(...await listPullRequests(slug, ['--state', 'merged', '--head', deps.issueBranch(issueId)], deps));
  }
  if (own.some((pr) => counts(pr) && isPlanPullRequestBody(pr.body, issueId) && !saysPartOfIssue(pr.body, issueId))) return [];
  const named = own.map((pr) => `#${pr.number}`).join(', ');
  return [{
    kind: 'partial',
    text: reopenedAt !== null
      ? `no pull request that closes ${issueId} has merged since it was reopened`
      : named
      ? `no merged pull request closes ${issueId}: ${named} ${own.length > 1 ? 'deliver only parts' : 'delivers only a part'} of it`
      : `no merged pull request closes ${issueId}`,
  }];
}

function belongsTo(pr: PullRequestText, issueId: string): boolean {
  return branchNamesIssue(pr.headRefName, issueId)
    || pr.title.toUpperCase().startsWith(`${issueId.toUpperCase()}:`)
    || saysPartOfIssue(pr.body, issueId)
    || isPlanPullRequestBody(pr.body, issueId);
}

async function openPullRequests(ctx: LifecycleContext, repositories: IssueRepository[], deps: CloseOutHoldDeps): Promise<PullRequestText[]> {
  const open: PullRequestText[] = [];
  for (const { slug } of repositories) {
    open.push(...(await listPullRequests(slug, ['--state', 'open'], deps)).filter((pr) => belongsTo(pr, ctx.issueId)));
  }
  return open;
}

async function openBranchHolds(ctx: LifecycleContext, repositories: IssueRepository[], openBranches: ReadonlySet<string>, deps: CloseOutHoldDeps): Promise<CloseOutHold[]> {
  const holds: CloseOutHold[] = [];
  for (const { slug, path } of repositories) {
    for (const line of (await deps.listRemoteBranches(path, `*${ctx.issueId.toLowerCase()}*`)).split('\n')) {
      const [sha, ref] = line.trim().split(/\s+/);
      const branch = ref?.replace(/^refs\/heads\//, '');
      // The pattern also matches PAN-71990 for PAN-7199. A branch with an open pull request is already named.
      if (!sha || !branch || !branchNamesIssue(branch, ctx.issueId) || openBranches.has(branch)) continue;
      if (!await commitIsMerged(slug, sha, deps.gh)) {
        holds.push({ kind: 'open-branch', text: `the pushed branch ${branch} has commits that are not merged` });
      }
    }
  }
  return holds;
}

/** Everything that says the issue is not finished; empty when nothing does. Never throws. */
export async function readCloseOutHolds(ctx: LifecycleContext, overrides: Partial<CloseOutHoldDeps> = {}): Promise<CloseOutHold[]> {
  if (!ctx.github) return [];
  const deps: CloseOutHoldDeps = { ...defaultDeps, ...overrides };
  const holds: CloseOutHold[] = [];
  const read = async <T>(what: string, load: () => Promise<T>): Promise<T | null> => {
    try {
      return await load();
    } catch (error) {
      const reason = (error instanceof Error ? error.message : String(error)).split('\n')[0]!.slice(0, 200);
      holds.push({ kind: 'unreadable', text: `could not read ${what}: ${reason}` });
      return null;
    }
  };

  const repositories = await read('the repositories of the issue', () => deps.repositories(ctx));
  if (!repositories) return holds;
  holds.push(...await read('which pull requests close the issue', () => partialHold(ctx, repositories, deps)) ?? []);
  const open = await read('the open pull requests', () => openPullRequests(ctx, repositories, deps)) ?? [];
  holds.push(...open.map((pr): CloseOutHold => ({ kind: 'open-pr', text: `pull request #${pr.number} of the issue is still open` })));
  const openBranches = new Set(open.map((pr) => pr.headRefName));
  holds.push(...await read('the pushed branches of the issue', () => openBranchHolds(ctx, repositories, openBranches, deps)) ?? []);
  return holds;
}
