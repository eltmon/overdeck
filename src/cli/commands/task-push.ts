/**
 * `pan task push <issue>` (PAN-6131): push the issue's own branch in every repository of the
 * caller's workspace, so `pan task done` can verify the item's commit on origin.
 *
 * An isolated agent's CLI forwards this verb to the dashboard (`POST /api/self/cli`), which runs it
 * on the host with the operator's git credentials; the sandbox never sees the ssh key. Run
 * unisolated, it pushes the same way locally. The rules live in `lib/work/branch-push.ts`.
 *
 * PAN-8090: the agent of a private ticket may not write the text of a pull request. Work without `pan done` (a strike, or
 * an issue on Deft's pipeline) would then have none, so its push opens the pull request.
 */
import { basename, dirname, join, resolve } from 'node:path';

import { computeWorkspaceRepoRoots, resolveProjectReposForIssue } from '../../lib/project-repos.js';
import { resolveProjectFromIssueSync } from '../../lib/projects.js';
import { isDeftPipelineIssue } from '../../lib/deft/issue-pipeline.js';
import { getForgeAdapter } from '../../lib/forge.js';
import { trustedGitEnv } from '../../lib/git/trusted-git-env.js';
import { linkCreatedPullRequestToIssueConversations } from '../../lib/overdeck/conversation-pull-requests.js';
import { splitProjectOf } from '../../lib/projects/issues-repo.js';
import { buildPullRequestText } from '../../lib/pull-request-text.js';
import { resolveGitHubPullRequestRepo } from '../../lib/tracker-utils.js';
import { pushIssueBranches, trustedGitDir, type BranchPushOutcome, type BranchPushRepo } from '../../lib/work/branch-push.js';

/**
 * The issue workspace that holds `cwd`: `<project>/workspaces/feature-<issue>`, or its `-strike`
 * or `-slot-<n>` sibling. Null when `cwd` is in none of them.
 */
export function issueWorkspaceFromCwd(projectPath: string, issueId: string, cwd: string): string | null {
  const workspaces = join(resolve(projectPath), 'workspaces');
  const name = new RegExp(`^feature-${issueId.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:-strike|-slot-\\d+)?$`);
  for (let dir = resolve(cwd); dir !== dirname(dir); dir = dirname(dir)) {
    if (dirname(dir) === workspaces && name.test(basename(dir))) return dir;
  }
  return null;
}

/** The repositories `pan task push` pushes for `issueId` from `cwd`. */
export function branchPushRepos(issueId: string, cwd: string): BranchPushRepo[] {
  const project = resolveProjectFromIssueSync(issueId);
  const repos = resolveProjectReposForIssue(issueId);
  if (!project || !repos || repos.length === 0) throw new Error(`Could not resolve a registered project for ${issueId}.`);
  const workspacePath = issueWorkspaceFromCwd(project.projectPath, issueId, cwd)
    ?? join(project.projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`);
  const roots = computeWorkspaceRepoRoots(repos, issueId, workspacePath);
  if (roots.some((root) => root.degradedPolyrepo)) throw new Error(`No repository checkouts were found under ${workspacePath}.`);
  return roots.map((root) => {
    const repo = repos.find((candidate) => candidate.repoKey === root.repoKey) ?? repos[0]!;
    return { repoKey: root.repoKey, dir: root.dir, sourceRepoPath: repo.repoPath, sourceBranch: root.sourceBranch, targetBranch: root.targetBranch };
  });
}

/** Whether the push of this branch opens its pull request. */
async function opensPullRequest(issueId: string, branch: string | null): Promise<boolean> {
  if (!splitProjectOf(issueId)) return false;
  return branch?.startsWith('strike/') === true || isDeftPipelineIssue(issueId);
}

/** Opens the pull request of a pushed branch, or finds the open one, and returns its address. */
async function openPullRequest(issueId: string, repo: BranchPushRepo, branch: string): Promise<string> {
  const env = await trustedGitEnv(repo.dir, repo.sourceRepoPath, trustedGitDir);
  const repos = resolveProjectReposForIssue(issueId) ?? [];
  // In the checkout of a fork `gh` would pick the repository it was forked from (PAN-6285).
  const code = repos.length === 1 ? resolveGitHubPullRequestRepo(issueId) : null;
  const { url } = await getForgeAdapter(repos.find(({ repoKey }) => repoKey === repo.repoKey)?.forge ?? 'github').createReviewArtifact({
    ...await buildPullRequestText(issueId, { workspacePath: repo.dir, dir: repo.dir, targetBranch: repo.targetBranch, env }),
    sourceBranch: branch, targetBranch: repo.targetBranch, cwd: repo.dir, env,
    ...(code ? { repository: `${code.owner}/${code.repo}` } : {}),
  });
  if (!url) throw new Error('the forge gave no address');
  linkCreatedPullRequestToIssueConversations(issueId, url, repo.dir);
  return url;
}

/** Pushes, and opens the pull requests that nobody else opens. */
export async function pushAndOpen(issueId: string, repos: readonly BranchPushRepo[]): Promise<BranchPushOutcome[]> {
  const outcomes = await pushIssueBranches(issueId, repos);
  for (const [index, { ok, held, branch, message }] of outcomes.entries()) {
    if (!ok || held || branch === null || !(await opensPullRequest(issueId, branch))) continue;
    try {
      outcomes[index]!.message = `${message}\nPull request: ${await openPullRequest(issueId, repos[index]!, branch)}`;
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      Object.assign(outcomes[index]!, { ok: false, message: `${branch} is pushed, but its pull request could not be opened: ${reason}\nRun pan task push ${issueId} again.` });
    }
  }
  return outcomes;
}

function report(outcome: BranchPushOutcome): string {
  const head = `${outcome.repoKey}\t${outcome.branch ?? '(no branch)'}\t${outcome.held ? 'held' : outcome.ok ? 'pushed' : 'refused'}`;
  return outcome.message ? `${head}\n${outcome.message.replace(/^/gm, '  ')}` : head;
}

export async function runTaskPush(issue: string, options: { json?: boolean } = {}): Promise<void> {
  const issueId = issue.toUpperCase();
  const outcomes = await pushAndOpen(issueId, branchPushRepos(issueId, process.cwd()));
  if (options.json) console.log(JSON.stringify(outcomes, null, 2));
  else for (const outcome of outcomes) (outcome.ok ? console.log : console.error)(report(outcome));
  if (outcomes.some((outcome) => !outcome.ok)) {
    process.exitCode = 1;
    if (!options.json) {
      console.error('Only the issue branch of a workspace worktree is pushed. In a workspace that is not one (a remote clone, for example), push with `git push origin <branch>`.');
    }
  }
}
