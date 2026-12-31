/**
 * PAN-7259: what says a GitHub issue is not finished although a pull request of
 * it merged. The automatic close-out waits on every hold; `pan close` prints
 * them as warnings.
 *
 * - `partial`: no merged pull request finishes the issue. One does when GitHub
 *   links it by a closing reference, or when it is the pull request Overdeck
 *   opened for the issue's plan. "Part of #n" never does, and neither does one
 *   that merged before Overdeck last closed the issue out: the issue is open
 *   again for work that came later.
 *   An issue with registered member projects, or adopted from an existing pull
 *   request, is exempt: its member set says when it is complete, and the merge
 *   read already waits for every member (PAN-7123).
 * - `reopened`: a pull request finished the issue, and someone reopened it after
 *   that merge: the reopen says the work is not done (PAN-7265; #243 was
 *   reopened after #1406). The post-merge step also reopens an issue, one that
 *   GitHub closed at the merge; that reopen follows its label
 *   `verifying-on-main` within seconds and does not count (#7201).
 * - `open-pr`: another pull request of the issue is open, or one that closes it.
 * - `open-branch`: a pushed branch of the issue has commits that no merged pull
 *   request holds. Squash merges leave a merged branch ahead of main for good,
 *   so "ahead of main" alone says nothing (PAN-7130). Two kinds never hold
 *   (PAN-7453): `evidence/<issue>` with nothing but the pictures its pull
 *   request shows, and a branch whose whole content came in with a merged pull
 *   request of the issue (`branch-content.ts`).
 * - `unreadable`: one of these reads failed. A failed read is never an answer.
 */
import { backgroundExecFile } from '../background-exec.js';
import { hostGitEnv } from '../git/folder-git.js';
import { printLines, type GhPick } from '../github-quota/gh-pick.js';
import { runGh } from '../github-quota/run-gh.js';
import { branchNamesIssue, isPlanPullRequestBody, saysPartOfIssue } from '../issue-pr-reference.js';
import { gitHubRepoForListing } from '../overdeck/github-listing-repos.js';
import { ownRepositoryRows } from '../pr-head-repository.js';
import { resolveProjectReposForIssue } from '../project-repos.js';
import { splitProjectOf } from '../projects/issues-repo.js';
import { adoptedHomePullRequest, hasRegisteredMembers, reviewBranchFor } from '../workspace-manager/issue-members.js';
import { branchContentIsMerged } from './branch-content.js';
import { codeRepositoryFor } from './code-repository.js';
import { listClosingPullRequests, type ClosingPullRequestRef } from './dod-closing-pr.js';
import type { LifecycleContext } from './types.js';
import { throughGitDoor } from '../network/git-network.js';

/** A pushed branch, its tip, and the checkout whose `origin` has it. */
export interface HeldBranch { name: string; sha: string; repoPath: string }

export interface CloseOutHold {
  kind: 'partial' | 'reopened' | 'open-pr' | 'open-branch' | 'unreadable';
  /** One sentence for the operator, naming the pull request or branch. */
  text: string;
  /** Of an `open-branch` hold, for the message to its author (`leftover-branch-notice.ts`). */
  branch?: HeldBranch;
}

export interface IssueRepository {
  /** `owner/repo` on GitHub. */
  slug: string;
  /** The checkout whose `origin` is that repository. */
  path: string;
}

export type PullRequestsWanted = 'open' | { mergedFrom: string };

export interface CloseOutHoldDeps {
  gh: (args: string[], pick?: GhPick) => Promise<string>;
  /** The open pull requests, or the merged ones of a branch, without those of forks. Asked through `gh` when left out. */
  listPullRequests?: (slug: string, which: PullRequestsWanted) => Promise<PullRequestText[]>;
  /** See `commitIsMerged`. Asked through `gh` when left out. */
  commitIsMerged?: (slug: string, sha: string) => Promise<boolean>;
  listClosingPullRequests: (github: NonNullable<LifecycleContext['github']>) => Promise<ClosingPullRequestRef[]>;
  /** When Overdeck last closed the issue out, and when someone last reopened it (epoch ms), or null. */
  readHistory: (github: NonNullable<LifecycleContext['github']>) => Promise<{ closedOutAt: number | null; reopenedAt: number | null }>;
  /** `git ls-remote --heads origin <pattern>` in the checkout. */
  listRemoteBranches: (repoPath: string, pattern: string) => Promise<string>;
  /** Whether merging the commit into the last commit of one of the pull requests changes nothing. */
  contentIsMerged: (repoPath: string, sha: string, pullRequests: readonly number[]) => Promise<boolean>;
  repositories: (ctx: LifecycleContext) => Promise<IssueRepository[]>;
  /** The issue's pull requests are a recorded set: member projects, or an adopted pull request. */
  hasMemberSet: (issueId: string) => boolean;
  /** The issue's own branch: `feature/<issue>`, or an external review worktree's. */
  issueBranch: (issueId: string) => string;
}

async function defaultRepositories(ctx: LifecycleContext): Promise<IssueRepository[]> {
  const code = codeRepositoryFor(ctx);
  const home = code ? { slug: `${code.owner}/${code.repo}`, path: ctx.projectPath } : null;
  const repos = (resolveProjectReposForIssue(ctx.issueId) ?? []).filter((repo) => repo.forge === 'github');
  if (repos.length <= 1) return home ? [{ ...home, path: repos[0]?.repoPath ?? home.path }] : [];
  const found = await Promise.all(repos.map(async (repo) => ({ slug: await gitHubRepoForListing(repo.repoPath), path: repo.repoPath })));
  return found.filter((repo): repo is IssueRepository => repo.slug !== null);
}

const HISTORY_QUERY = `query($owner: String!, $repo: String!, $number: Int!) {
  repository(owner: $owner, name: $repo) { issue(number: $number) {
    labeled: timelineItems(last: 100, itemTypes: [LABELED_EVENT]) { nodes { ... on LabeledEvent { createdAt label { name } } } }
    reopened: timelineItems(last: 30, itemTypes: [REOPENED_EVENT]) { nodes { ... on ReopenedEvent { createdAt } } }
  } }
}`;

/** How soon after its label the post-merge step reopens the issue; one edit of its labels lies between. */
const POST_MERGE_REOPEN_MS = 5 * 60_000;

interface HistoryEvent { createdAt: string; label?: { name?: string } }

/** The last close-out, and the last reopen that is not the post-merge step's own. */
export function readIssueHistory(labeled: readonly HistoryEvent[], reopened: readonly HistoryEvent[]): { closedOutAt: number | null; reopenedAt: number | null } {
  const timesOf = (name: string) => labeled.filter(({ label }) => label?.name === name).map(({ createdAt }) => Date.parse(createdAt));
  const verifying = timesOf('verifying-on-main');
  const bySomeone = reopened.map(({ createdAt }) => Date.parse(createdAt))
    .filter((at) => !verifying.some((labelledAt) => at >= labelledAt && at - labelledAt <= POST_MERGE_REOPEN_MS));
  return { closedOutAt: timesOf('closed-out').at(-1) ?? null, reopenedAt: bySomeone.at(-1) ?? null };
}

export const defaultHoldDeps: CloseOutHoldDeps = {
  gh: async (args, pick) => (await runGh(args, { fallbackCaller: 'close-out', timeout: 20_000, maxBuffer: 16 * 1024 * 1024, pick })).stdout,
  listClosingPullRequests,
  readHistory: async ({ owner, repo, number }) => {
    const stdout = await defaultHoldDeps.gh(['api', 'graphql', '-f', `query=${HISTORY_QUERY}`, '-f', `owner=${owner}`, '-f', `repo=${repo}`, '-F', `number=${number}`]);
    const issue = JSON.parse(stdout)?.data?.repository?.issue;
    if (!Array.isArray(issue?.labeled?.nodes) || !Array.isArray(issue?.reopened?.nodes)) throw new Error('the issue history could not be read');
    return readIssueHistory(issue.labeled.nodes, issue.reopened.nodes);
  },
  listRemoteBranches: async (repoPath, pattern) => {
    const env = await hostGitEnv(repoPath);
    const { stdout } = await throughGitDoor(repoPath, ['ls-remote', '--heads', 'origin', pattern],
      () => backgroundExecFile('git', ['ls-remote', '--heads', 'origin', pattern], { cwd: repoPath, timeout: 30_000, ...(env ? { env } : {}) }));
    return stdout;
  },
  contentIsMerged: branchContentIsMerged,
  repositories: defaultRepositories,
  hasMemberSet: (issueId) => hasRegisteredMembers(issueId) || adoptedHomePullRequest(issueId) !== null,
  issueBranch: reviewBranchFor,
};

export interface PullRequestText {
  number: number;
  title: string;
  body: string;
  headRefName: string;
  mergedAt?: string | null;
  isCrossRepository?: boolean;
}

export async function listPullRequests(slug: string, which: PullRequestsWanted, deps: CloseOutHoldDeps): Promise<PullRequestText[]> {
  if (deps.listPullRequests) return deps.listPullRequests(slug, which);
  const filter = which === 'open' ? ['--state', 'open'] : ['--state', 'merged', '--head', which.mergedFrom];
  const stdout = await deps.gh(['pr', 'list', '--repo', slug, ...filter, '--limit', which === 'open' ? '1000' : '100', '--json', 'number,title,body,headRefName,mergedAt,isCrossRepository']);
  return ownRepositoryRows(JSON.parse(stdout) as PullRequestText[]);
}

/** Whether the commit reached its target through a merged pull request, squashed or not. */
export async function commitIsMerged(slug: string, sha: string, gh: CloseOutHoldDeps['gh'] = defaultHoldDeps.gh): Promise<boolean> {
  const merged = JSON.parse(await gh(['pr', 'list', '--repo', slug, '--state', 'merged', '--search', sha, '--json', 'number'])) as unknown[];
  if (merged.length > 0) return true;
  // A commit that was pushed to the default branch without a pull request.
  let ahead: string;
  try {
    ahead = (await gh(['api', `repos/${slug}/compare/HEAD...${sha}`], (json) => printLines([(json as { ahead_by: number }).ahead_by]))).trim();
  } catch (error) {
    // GitHub does not know a commit that was never pushed.
    if (/HTTP 404/.test(`${(error as { stderr?: unknown }).stderr ?? ''} ${String(error)}`)) return false;
    throw error;
  }
  if (!/^\d+$/.test(ahead)) throw new Error(`GitHub did not compare ${sha.slice(0, 8)} with the default branch`);
  return ahead === '0';
}

type OwnMergedPullRequests = (slug: string) => Promise<PullRequestText[]>;

/** The merged pull requests of the issue's own branch, asked once per repository. GitHub names the strike of a private ticket nowhere else (PAN-8090). */
function ownMergedPullRequests(issueId: string, deps: CloseOutHoldDeps): OwnMergedPullRequests {
  const lists = new Map<string, Promise<PullRequestText[]>>();
  const branches = [deps.issueBranch(issueId), ...(splitProjectOf(issueId) ? [`strike/${issueId.toLowerCase()}`] : [])];
  return (slug) => {
    let list = lists.get(slug);
    if (!list) lists.set(slug, list = Promise.all(branches.map((mergedFrom) => listPullRequests(slug, { mergedFrom }, deps))).then((found) => found.flat()));
    return list;
  };
}

async function partialHold(ctx: LifecycleContext, repositories: IssueRepository[], closing: ClosingPullRequestRef[], ownMerged: OwnMergedPullRequests, deps: CloseOutHoldDeps): Promise<CloseOutHold[]> {
  const { github, issueId } = ctx;
  if (!github || deps.hasMemberSet(issueId)) return [];
  const { closedOutAt, reopenedAt } = await deps.readHistory(github);
  const counts = (pr: { mergedAt?: string | null }) => closedOutAt === null || Date.parse(pr.mergedAt ?? '') > closedOutAt;
  const own: PullRequestText[] = [];
  for (const { slug } of repositories) own.push(...await ownMerged(slug));
  const finishing = [
    ...closing.filter((ref) => ref.state === 'MERGED'),
    ...own.filter((pr) => isPlanPullRequestBody(pr.body, issueId) && !saysPartOfIssue(pr.body, issueId)),
  ].filter(counts);
  if (finishing.some((pr) => reopenedAt === null || Date.parse(pr.mergedAt ?? '') > reopenedAt)) return [];
  if (finishing.length > 0) {
    const numbers = [...new Set(finishing.map((pr) => `#${pr.number}`))].join(', ');
    return [{ kind: 'reopened', text: `${issueId} was reopened after ${numbers} merged, so its work is not done` }];
  }
  const named = own.filter(counts).map((pr) => `#${pr.number}`).join(', ');
  return [{
    kind: 'partial',
    text: `no ${closedOutAt === null ? 'merged pull request closes' : 'pull request merged since the last close-out closes'} ${issueId}`
      + (named ? `: ${named} merged without closing it` : ''),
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
    open.push(...(await listPullRequests(slug, 'open', deps)).filter((pr) => belongsTo(pr, ctx.issueId)));
  }
  return open;
}

/** The closing references GitHub lists from the issue's own repositories; a stranger's repository can name it too. */
async function closingPullRequests(ctx: LifecycleContext, repositories: IssueRepository[], deps: CloseOutHoldDeps): Promise<ClosingPullRequestRef[]> {
  if (!ctx.github) return [];
  const code = codeRepositoryFor(ctx);
  const own = new Set([...(code ? [`${code.owner}/${code.repo}`] : []), ...repositories.map(({ slug }) => slug)].map((slug) => slug.toLowerCase()));
  return (await deps.listClosingPullRequests(ctx.github)).filter((ref) => own.has(ref.repository.nameWithOwner.toLowerCase()));
}

export const PICTURE_OR_RECORDING = /\.(?:png|jpe?g|gif|webp|avif|svg|mp4|webm|mov)$/i;

/**
 * Whether the commit's whole tree is pictures and recordings. Such a branch starts from a commit without a
 * parent; one cut from main has the sources in its tree. A list that is cut short or not readable is a no.
 */
async function holdsOnlyPictures(slug: string, sha: string, gh: CloseOutHoldDeps['gh']): Promise<boolean> {
  try {
    const tree = JSON.parse(await gh(['api', `repos/${slug}/git/trees/${sha}?recursive=1`])) as { truncated?: boolean; tree?: Array<{ path: string; type: string }> };
    const files = (tree.tree ?? []).filter(({ type }) => type !== 'tree');
    return tree.truncated === false && files.length > 0 && files.every(({ path, type }) => type === 'blob' && PICTURE_OR_RECORDING.test(path));
  } catch {
    return false;
  }
}

async function openBranchHolds(
  ctx: LifecycleContext, repositories: IssueRepository[], openBranches: ReadonlySet<string>, mergedNumbers: (slug: string) => Promise<number[]>, deps: CloseOutHoldDeps,
): Promise<CloseOutHold[]> {
  const holds: CloseOutHold[] = [];
  for (const { slug, path } of repositories) {
    for (const line of (await deps.listRemoteBranches(path, `*${ctx.issueId.toLowerCase()}*`)).split('\n')) {
      const [sha, ref] = line.trim().split(/\s+/);
      const branch = ref?.replace(/^refs\/heads\//, '');
      // The pattern also matches PAN-71990 for PAN-7199. A branch with an open pull request is already named.
      if (!sha || !branch || !branchNamesIssue(branch, ctx.issueId) || openBranches.has(branch)) continue;
      if (branch === `evidence/${ctx.issueId.toLowerCase()}` && await holdsOnlyPictures(slug, sha, deps.gh)) continue;
      const isMerged = deps.commitIsMerged ?? ((of, commit) => commitIsMerged(of, commit, deps.gh));
      if (await isMerged(slug, sha) || await deps.contentIsMerged(path, sha, await mergedNumbers(slug))) continue;
      holds.push({ kind: 'open-branch', text: `the pushed branch ${branch} has commits that are not merged`, branch: { name: branch, sha, repoPath: path } });
    }
  }
  return holds;
}

/** Everything that says the issue is not finished; empty when nothing does. Never throws. */
export async function readCloseOutHolds(ctx: LifecycleContext, overrides: Partial<CloseOutHoldDeps> = {}): Promise<CloseOutHold[]> {
  if (!ctx.github) return [];
  const deps: CloseOutHoldDeps = { ...defaultHoldDeps, ...overrides };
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
  const closing = await read('which pull requests close the issue', () => closingPullRequests(ctx, repositories, deps));
  const ownMerged = ownMergedPullRequests(ctx.issueId, deps);
  if (closing) holds.push(...await read('the merged pull requests', () => partialHold(ctx, repositories, closing, ownMerged, deps)) ?? []);
  const open = await read('the open pull requests', () => openPullRequests(ctx, repositories, deps)) ?? [];
  const openNumbers = new Set([...open.map((pr) => pr.number), ...(closing ?? []).filter((ref) => ref.state === 'OPEN').map((ref) => ref.number)]);
  holds.push(...[...openNumbers].map((number): CloseOutHold => ({ kind: 'open-pr', text: `pull request #${number} of the issue is still open` })));
  const openBranches = new Set(open.map((pr) => pr.headRefName));
  const mergedNumbers = async (slug: string) => [...new Set([
    ...(await ownMerged(slug)).map(({ number }) => number),
    ...(closing ?? []).filter((ref) => ref.state === 'MERGED' && ref.repository.nameWithOwner.toLowerCase() === slug.toLowerCase()).map(({ number }) => number),
  ])];
  holds.push(...await read('the pushed branches of the issue', () => openBranchHolds(ctx, repositories, openBranches, mergedNumbers, deps)) ?? []);
  return holds;
}
