/**
 * `pan task push <issue>` (PAN-6131): push the issue's own branch in every repository of the
 * caller's workspace, so `pan task done` can verify the item's commit on origin.
 *
 * An isolated agent's CLI forwards this verb to the dashboard (`POST /api/self/cli`), which runs it
 * on the host with the operator's git credentials; the sandbox never sees the ssh key. Run
 * unisolated, it pushes the same way locally. The rules live in `lib/work/branch-push.ts`.
 */
import { basename, dirname, join, resolve } from 'node:path';

import { computeWorkspaceRepoRoots, resolveProjectReposForIssue } from '../../lib/project-repos.js';
import { resolveProjectFromIssueSync } from '../../lib/projects.js';
import { pushIssueBranches, type BranchPushOutcome, type BranchPushRepo } from '../../lib/work/branch-push.js';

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

function report(outcome: BranchPushOutcome): string {
  const head = `${outcome.repoKey}\t${outcome.branch ?? '(no branch)'}\t${outcome.held ? 'held' : outcome.ok ? 'pushed' : 'refused'}`;
  return outcome.message ? `${head}\n${outcome.message.replace(/^/gm, '  ')}` : head;
}

export async function runTaskPush(issue: string, options: { json?: boolean } = {}): Promise<void> {
  const issueId = issue.toUpperCase();
  const outcomes = await pushIssueBranches(issueId, branchPushRepos(issueId, process.cwd()));
  if (options.json) console.log(JSON.stringify(outcomes, null, 2));
  else for (const outcome of outcomes) (outcome.ok ? console.log : console.error)(report(outcome));
  if (outcomes.some((outcome) => !outcome.ok)) {
    process.exitCode = 1;
    if (!options.json) {
      console.error('Only the issue branch of a workspace worktree is pushed. In a workspace that is not one (a remote clone, for example), push with `git push origin <branch>`.');
    }
  }
}
