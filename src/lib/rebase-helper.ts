/**
 * Rebase-onto-target helper for `pan done`.
 *
 * Before creating review artifacts (PRs), rebase each repo in the merge set
 * onto its target branch and push. This absorbs the rebase step into
 * `pan done` so work agents don't have to orchestrate rebase → push →
 * submit as a multi-step task that they sometimes drop partway.
 *
 * PAN-6983: an adopted member of a spanning issue is never rebased or pushed;
 * its result is `blocked` with "adopted PR: Overdeck does not rebase it" and
 * the other members still run.
 *
 * Conflict handling:
 *   - `.pan/*` and legacy `.planning/*` files: auto-resolved to the feature
 *     commit's copy, so the branch's planning edits survive (PAN-6007).
 *   - Project-level `.pan/` paths (`PROJECT_LEVEL_PAN_PATHS`), which are
 *     committed on the target branch: auto-resolved to the target's copy.
 *   - Any other conflicts: abort rebase, surface error, agent resolves manually.
 *
 * PAN-5754, PAN-6855: `pan done` runs outside the agent's sandbox, and the workspace is
 * agent-writable. So the rebase, its conflict resolution and the merge fallback run on commit ids in
 * a private tree (`private-worktree.ts`) no agent can write, and the workspace then moves to the
 * result. It refuses to start while a rebase is in progress in the workspace: HEAD sits mid-rebase.
 *
 * PAN-6692: the workspace's `.git` file is agent-writable too: in a polyrepo workspace the agent
 * can rename its repository directory and leave a new `.git` there naming a git dir of its own,
 * with its own `origin`, `core.sshCommand` or credential helper. So every git command here runs
 * with `GIT_DIR` set to the git dir found from the project's registered checkout
 * (`trustedGitDir`, shared with `pan task push`) and `GIT_WORK_TREE` set to the workspace
 * repository (`trustedGitEnv`). A workspace that is not a worktree of the registered checkout, or
 * that holds a nested repository the checkout does not have (PAN-6747), is refused.
 */

import { exec, execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { memberWorkspaceRoot, type MergeSet, type MergeSetRepoState } from './merge-set.js';
import { mergeInPrivateWorktree, moveWorkspace, readHead, withPrivateWorktree, type PrivateWorktree } from './git/private-worktree.js';
import { trustedGitEnv, workspaceRootGitEnv } from './git/trusted-git-env.js';
import { PROJECT_LEVEL_PAN_PATHS } from './pan-dir/types.js';
import { isAdoptedMember } from './workspace-manager/issue-members.js';
import { operatorPushRefusal } from './projects/push-policy.js';

/** PAN-6983: why an adopted member is not rebased. */
export const ADOPTED_REBASE_BLOCKED = 'adopted PR: Overdeck does not rebase it';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile); // PAN-5702 (F-15): conflicted file names as argv, never through a shell

export interface RebaseResult {
  repoKey: string;
  /** `blocked` (PAN-6983): an adopted member's PR, which Overdeck never rebases or pushes; the others still run. */
  outcome: 'rebased' | 'already-current' | 'conflict' | 'error' | 'blocked';
  message?: string;
  conflictFiles?: string[];
}

export interface RebaseAllResult {
  success: boolean;
  results: RebaseResult[];
  firstFailure?: RebaseResult;
}

export interface RebaseHelperDeps {
  /** The git dir of the checkout at `dir`, found from the registered checkout; throws when there is none. */
  resolveGitDir?: (dir: string, sourceRepoPath: string) => Promise<string>;
}

/**
 * Rebase every repo in the merge set onto its target and push. A failed repo is
 * reported in the result (`success: false`); it rejects only on an unexpected
 * exception.
 */
export async function rebaseAndPushRepos(
  workspacePath: string,
  mergeSet: MergeSet,
  deps: RebaseHelperDeps = {},
): Promise<RebaseAllResult> {
  const results: RebaseResult[] = [];

  // PAN-7128: only the operator rebases and pushes an operator-push issue's branch.
  const policyRefusal = operatorPushRefusal(mergeSet.issueId);
  if (policyRefusal) {
    const blocked = mergeSet.repos.map((repo): RebaseResult => ({ repoKey: repo.repoKey, outcome: 'blocked', message: policyRefusal }));
    return { success: false, results: blocked, ...(blocked[0] ? { firstFailure: blocked[0] } : {}) };
  }

  // getMergeSet and ensureMergeSetForIssue always set the layout of a stored set.
  const members = mergeSet.layout === 'members';
  for (const repo of mergeSet.repos) {
    if (members && isAdoptedMember(mergeSet.issueId, repo.repoKey)) {
      results.push({ repoKey: repo.repoKey, outcome: 'blocked', message: ADOPTED_REBASE_BLOCKED });
      continue;
    }
    let repoPath = mergeSet.workspaceType === 'polyrepo'
      ? join(workspacePath, repo.repoKey)
      : workspacePath;

    // PAN-6944: a member never reads as current for want of a checkout; a missing worktree is an error.
    if (!members && !existsSync(join(repoPath, '.git'))) {
      results.push({ repoKey: repo.repoKey, outcome: 'already-current', message: 'No .git directory' });
      continue;
    }

    let gitEnv: NodeJS.ProcessEnv;
    try {
      if (members) ({ repoPath, gitEnv } = await memberRepoGit(mergeSet.issueId, workspacePath, repo, deps));
      else gitEnv = await trustedGitEnv(repoPath, repo.repoPath, deps.resolveGitDir);
    } catch (err: any) {
      const failure: RebaseResult = {
        repoKey: repo.repoKey,
        outcome: 'error',
        message: `Refused to run git in ${repoPath}: ${err.message}. pan done runs git only through the git dir the project's registered checkout records for this workspace.`,
      };
      results.push(failure);
      return { success: false, results, firstFailure: failure };
    }

    const result = await rebaseOneRepo(repoPath, gitEnv, repo.sourceBranch, repo.targetBranch, repo.repoKey);
    results.push(result);

    if (result.outcome === 'conflict' || result.outcome === 'error') {
      return { success: false, results, firstFailure: result };
    }
  }

  return { success: true, results };
}

/** PAN-6944: a member's worktree, found by exact key, with the trusted git environment of its registered checkout. */
async function memberRepoGit(
  issueId: string,
  workspacePath: string,
  repo: MergeSetRepoState,
  deps: RebaseHelperDeps,
): Promise<{ repoPath: string; gitEnv: NodeJS.ProcessEnv }> {
  const root = memberWorkspaceRoot(issueId, workspacePath, repo.repoKey);
  return { repoPath: root.dir, gitEnv: await workspaceRootGitEnv(issueId, root, deps.resolveGitDir) };
}

async function rebaseOneRepo(
  repoPath: string,
  gitEnv: NodeJS.ProcessEnv,
  sourceBranch: string,
  targetBranch: string,
  repoKey: string
): Promise<RebaseResult> {
  const workspace = { dir: repoPath, env: gitEnv };
  let head: string;
  try {
    // PAN-5754: never act on rebase state this call did not create (HEAD sits mid-rebase too).
    if (await rebaseInProgress(repoPath, gitEnv)) return { repoKey, outcome: 'error', message: REBASE_IN_PROGRESS };
    head = await readHead(workspace);
  } catch (err: any) {
    return { repoKey, outcome: 'error', message: `Failed to read rebase state: ${err.message?.trim() || err.message}` };
  }
  try {
    return await withPrivateWorktree(workspace, head, async (tree) => {
      const git = (args: string[], timeout = 10000) => execFileAsync('git', args, { cwd: tree.dir, encoding: 'utf-8', timeout, env: tree.env });
      let target: string;
      try {
        target = await tree.fetch(targetBranch);
      } catch (err: any) {
        return { repoKey, outcome: 'error', message: `Failed to fetch origin/${targetBranch}: ${err.message?.trim() || err.message}` };
      }

      if (await isAncestor(git, target, head)) {
        // A new branch has no remote ref yet; the plain push below creates it.
        const remoteHead = await tree.fetch(sourceBranch).catch(() => '');
        // A commit made in the workspace since `head` was read is not on origin, so this is not current.
        const current = async (): Promise<RebaseResult> => (await readHead(workspace) === head
          ? { repoKey, outcome: 'already-current' }
          : { repoKey, outcome: 'error', message: 'The workspace got a new commit meanwhile, which was not pushed; run pan done again.' });
        if (head === remoteHead) return current();
        const lease: string[] = [];
        if (remoteHead) {
          try {
            if (!await isAncestor(git, remoteHead, head)) lease.push(`--force-with-lease=refs/heads/${sourceBranch}:${remoteHead}`);
          } catch (err) {
            return { repoKey, outcome: 'error', message: `Failed to compare feature history: ${err instanceof Error ? err.message : String(err)}` };
          }
        }
        try {
          await git(['push', ...lease, 'origin', `${head}:refs/heads/${sourceBranch}`], 60000);
          return current();
        } catch (err: any) {
          return { repoKey, outcome: 'error', message: `Push failed: ${err.message?.trim() || err.message}` };
        }
      }

      await tree.checkout();
      const failure = await rebaseTree(tree, target, sourceBranch, targetBranch);
      if (failure) return { repoKey, ...failure };
      const rebased = await readHead(tree);
      await moveWorkspace(workspace, head, rebased);
      try {
        await git(['push', '--force-with-lease', 'origin', `${rebased}:refs/heads/${sourceBranch}`], 60000);
      } catch (err: any) {
        return { repoKey, outcome: 'error', message: `Push failed: ${err.message?.trim() || err.message}` };
      }
      return { repoKey, outcome: 'rebased' };
    });
  } catch (err: any) {
    return { repoKey, outcome: 'error', message: `Rebase failed: ${err.message?.trim() || err.message}` };
  }
}

/** Whether `ancestor` is an ancestor of (or is) `of`; throws when git cannot tell. */
async function isAncestor(git: (args: string[]) => Promise<unknown>, ancestor: string, of: string): Promise<boolean> {
  try {
    await git(['merge-base', '--is-ancestor', ancestor, of]);
    return true;
  } catch (err) {
    if ((err as { code?: number | string }).code === 1) return false;
    throw err;
  }
}

/** Rebase the private tree's HEAD onto `target`, or merge `target` when a rebase conflicts. Null when done. */
async function rebaseTree(tree: PrivateWorktree, target: string, sourceBranch: string, targetBranch: string): Promise<Pick<RebaseResult, 'outcome' | 'message' | 'conflictFiles'> | null> {
  const options = { cwd: tree.dir, encoding: 'utf-8' as const, timeout: 120000, env: { ...tree.env, GIT_EDITOR: 'true' } };
  try {
    await execFileAsync('git', ['rebase', target], options);
    return null;
  } catch (rebaseErr: any) {
    const resolution = await tryResolvePlanningConflicts(tree.dir, tree.env);
    if (resolution.resolved) return null;
    await execFileAsync('git', ['rebase', '--abort'], options).catch(() => {});
    if (resolution.remainingConflicts.length === 0) {
      return { outcome: 'error', message: `Rebase failed: ${rebaseErr.message?.trim() || rebaseErr.message}` };
    }
  }
  // Fallback: try merge instead of rebase for non-planning conflicts.
  // Rebasing large branches (many commits) across file conflicts is painful;
  // a single merge commit is acceptable and far safer.
  const merge = await mergeInPrivateWorktree(tree, target, { message: `Merge remote-tracking branch 'origin/${targetBranch}' into ${sourceBranch}` });
  if (merge.kind !== 'failed') return null;
  if (merge.files.length === 0) return { outcome: 'error', message: `Merge failed: ${merge.stderr.trim()}` };
  return { outcome: 'conflict', message: `Merge conflicts: ${merge.files.join(', ')}`, conflictFiles: merge.files };
}

/**
 * Auto-resolve rebase conflicts if they are limited to planning artifacts in
 * `.pan/*` or legacy `.planning/*`, one whole side per file (line merging would
 * corrupt the JSON files).
 *
 * In a rebase git's sides are the reverse of a merge: `--ours` is the target
 * branch and `--theirs` is the feature commit being replayed (PAN-6007).
 */
async function tryResolvePlanningConflicts(
  repoPath: string,
  gitEnv: NodeJS.ProcessEnv,
): Promise<{ resolved: boolean; remainingConflicts: string[] }> {
  try {
    const { stdout } = await execAsync('git status --porcelain', {
      cwd: repoPath,
      encoding: 'utf-8',
      timeout: 10000,
      env: gitEnv,
    });

    const conflicts = stdout
      .split('\n')
      .filter(l => l.startsWith('UU ') || l.startsWith('AA ') || l.startsWith('DU ') || l.startsWith('UD '))
      .map(l => ({ status: l.substring(0, 2), file: l.substring(3).trim() }));
    const conflictFiles = conflicts.map(({ file }) => file);

    if (conflictFiles.length === 0) {
      return { resolved: false, remainingConflicts: [] };
    }

    const nonPlanningConflicts = conflictFiles.filter(
      f => !f.startsWith('.pan/') && !f.startsWith('.planning/'),
    );
    if (nonPlanningConflicts.length > 0) {
      return { resolved: false, remainingConflicts: nonPlanningConflicts };
    }

    for (const { status, file } of conflicts) {
      const keepTarget = PROJECT_LEVEL_PAN_PATHS.some((path) => file.startsWith(path));
      // DU: the target deleted the file; UD: the feature commit did. A deleted side has no copy to check out.
      if (status === (keepTarget ? 'DU' : 'UD')) {
        await execFileAsync('git', ['rm', '--quiet', '--', file], { cwd: repoPath, encoding: 'utf-8', timeout: 10000, env: gitEnv });
        continue;
      }
      await execFileAsync('git', ['checkout', keepTarget ? '--ours' : '--theirs', '--', file], { cwd: repoPath, encoding: 'utf-8', timeout: 10000, env: gitEnv });
      await execFileAsync('git', ['add', '--', file], { cwd: repoPath, encoding: 'utf-8', timeout: 10000, env: gitEnv });
    }

    await execAsync('git rebase --continue', {
      cwd: repoPath,
      encoding: 'utf-8',
      timeout: 60000,
      env: { ...gitEnv, GIT_EDITOR: 'true' },
    });

    return { resolved: true, remainingConflicts: [] };
  } catch {
    return { resolved: false, remainingConflicts: ['(error checking rebase status)'] };
  }
}

const REBASE_IN_PROGRESS =
  'A rebase is already in progress in this workspace. pan done does not continue it: finish it or run git rebase --abort, then run pan done again.';

/** Whether the repo's git dir holds rebase state (`rebase-merge`, `rebase-apply`). */
async function rebaseInProgress(repoPath: string, gitEnv: NodeJS.ProcessEnv): Promise<boolean> {
  for (const name of ['rebase-merge', 'rebase-apply']) {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--path-format=absolute', '--git-path', name], { cwd: repoPath, encoding: 'utf-8', timeout: 10000, env: gitEnv });
    const dir = stdout.trim();
    if (dir && await stat(dir).then(() => true, () => false)) return true;
  }
  return false;
}
