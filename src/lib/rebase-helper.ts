/**
 * Update-from-target and push helper for `pan done`.
 *
 * `probeTargetConflicts` says which repositories would conflict, and changes nothing. `updateBranches` merges each repository's target branch into its feature branch and pushes nothing.
 * `pushBranches` pushes exactly the commits it returned. They are separate, so `pan done` can check the
 * updated tree before anything reaches origin (PAN-7390).
 *
 * The update is a merge, not a rebase: a plain push of the branch still works after it, also when a check
 * fails and nothing was pushed, and the commit ids `pan task done` recorded stay valid.
 *
 * PAN-6983: an adopted member of a spanning issue is never updated or pushed;
 * its result is `blocked` with "adopted PR: Overdeck does not rebase it" and
 * the other members still run.
 *
 * Conflict handling:
 *   - `.pan/*` and legacy `.planning/*` files: auto-resolved to the feature
 *     branch's copy, so the branch's planning edits survive (PAN-6007).
 *   - Project-level `.pan/` paths (`PROJECT_LEVEL_PAN_PATHS`), which are
 *     committed on the target branch: auto-resolved to the target's copy.
 *   - Any other conflict: the workspace stays as it was, the result names the files, the agent resolves them.
 *
 * PAN-5754, PAN-6855: `pan done` runs outside the agent's sandbox, and the workspace is
 * agent-writable. So the merge and its conflict resolution run on commit ids in a private tree
 * (`private-worktree.ts`) no agent can write, and the workspace then moves to the result. It refuses to
 * start while a rebase is in progress in the workspace: HEAD sits mid-rebase.
 *
 * PAN-6692: the workspace's `.git` file is agent-writable too: in a polyrepo workspace the agent
 * can rename its repository directory and leave a new `.git` there naming a git dir of its own,
 * with its own `origin`, `core.sshCommand` or credential helper. So every git command here runs
 * with `GIT_DIR` set to the git dir found from the project's registered checkout
 * (`trustedGitDir`, shared with `pan task push`) and `GIT_WORK_TREE` set to the workspace
 * repository (`trustedGitEnv`). A workspace that is not a worktree of the registered checkout, or
 * that holds a nested repository the checkout does not have (PAN-6747), is refused.
 */

import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { promisify } from 'node:util';
import { memberWorkspaceRoot, type MergeSet, type MergeSetRepoState } from './merge-set.js';
import { mergeInPrivateWorktree, moveWorkspace, readHead, withPrivateWorktree, type PrivateWorktree, type WorkspaceRepository } from './git/private-worktree.js';
import { trustedGitEnv, workspaceRootGitEnv, type TrustedWorkspaceRepoRoot } from './git/trusted-git-env.js';
import { PROJECT_LEVEL_PAN_PATHS } from './pan-dir/types.js';
import { isAdoptedMember } from './workspace-manager/issue-members.js';
import { operatorPushRefusal } from './projects/push-policy.js';
import { ticketTextRefusal } from './work/ticket-text-check.js';

/** PAN-6983: why an adopted member is not rebased. */
export const ADOPTED_REBASE_BLOCKED = 'adopted PR: Overdeck does not rebase it';

const execFileAsync = promisify(execFile); // PAN-5702 (F-15): conflicted file names as argv, never through a shell

const LOCKFILES = new Set(['bun.lock', 'bun.lockb', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock']);

export interface RebaseResult {
  repoKey: string;
  /**
   * `updated`: the target was merged in. `pushed`: origin got `head`. `already-current`: there was nothing to do.
   * `blocked` (PAN-6983): an adopted member's PR, which Overdeck never updates or pushes; the others still run.
   */
  outcome: 'updated' | 'pushed' | 'already-current' | 'conflict' | 'error' | 'blocked';
  message?: string;
  conflictFiles?: string[];
  /** The repository's directory in the workspace. */
  dir?: string;
  /** The commit to check and push. */
  head?: string;
  /** The update changed a lockfile, so the installed packages can be out of date. */
  lockfileChanged?: boolean;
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

/** Overdeck resolves a conflict in these itself. The quote is git's, around an unusual name. */
const isPlanningFile = (file: string): boolean => /^"?\.(?:pan|planning)\//.test(file);

/** A repository whose branch conflicts with its target outside the planning files. */
export interface TargetConflict {
  repoKey: string;
  dir: string;
  targetBranch: string;
  files: string[];
}

/**
 * The repositories whose branch conflicts with its target: freshly fetched, or the local one of an issue
 * that stays on this computer (PAN-8021). Changes no workspace. A
 * repository it cannot tell for is left out: `updateBranches` stops on a conflict itself.
 */
export async function probeTargetConflicts(issueId: string, roots: readonly TrustedWorkspaceRepoRoot[]): Promise<TargetConflict[]> {
  const { probeBranchConflictPaths } = await import('./cloister/conflict-gate.js');
  const conflicts: TargetConflict[] = [];
  for (const { repoKey, dir, targetBranch, layout, gitEnv } of roots) {
    if (layout === 'members' && isAdoptedMember(issueId, repoKey)) continue;
    const { paths } = await probeBranchConflictPaths(issueId, dir, targetBranch, { resolveGitEnv: async () => gitEnv });
    const files = paths.filter((file) => !isPlanningFile(file));
    if (files.length > 0) conflicts.push({ repoKey, dir, targetBranch, files });
  }
  return conflicts;
}

/**
 * Merge each repository's target branch into its feature branch in the workspace. Pushes nothing. A
 * failed repository is reported in the result (`success: false`) and stops the run; an earlier one stays
 * updated. It rejects only on an unexpected exception.
 */
export async function updateBranches(
  workspacePath: string,
  mergeSet: MergeSet,
  deps: RebaseHelperDeps = {},
): Promise<RebaseAllResult> {
  return forEachRepo(workspacePath, mergeSet, deps, updateOneRepo);
}

/**
 * Push the commits `updateBranches` returned in `updated`, and nothing else: a workspace that is at
 * another commit by now is refused. Reports failures as `updateBranches` does.
 */
export async function pushBranches(
  workspacePath: string,
  mergeSet: MergeSet,
  updated: readonly RebaseResult[],
  deps: RebaseHelperDeps = {},
): Promise<RebaseAllResult> {
  return forEachRepo(workspacePath, mergeSet, deps, async (workspace, repo) => {
    const head = updated.find((result) => result.repoKey === repo.repoKey)?.head;
    if (!head) return { outcome: 'error', message: `${repo.repoKey} was not updated, so it was not pushed` };
    const ticketText = await ticketTextRefusal(mergeSet.issueId, workspace.dir, workspace.env, head);
    if (ticketText) return { outcome: 'error', message: ticketText };
    return pushOneRepo(workspace, repo, head);
  });
}

type RepoStep = (workspace: Required<WorkspaceRepository>, repo: MergeSetRepoState) => Promise<Omit<RebaseResult, 'repoKey' | 'dir'>>;

/** Run `step` in each repository Overdeck may write, with its trusted git environment, until one fails. */
async function forEachRepo(
  workspacePath: string,
  mergeSet: MergeSet,
  deps: RebaseHelperDeps,
  step: RepoStep,
): Promise<RebaseAllResult> {
  const results: RebaseResult[] = [];

  // PAN-7128: only the operator updates and pushes an operator-push issue's branch.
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

    const result: RebaseResult = { repoKey: repo.repoKey, dir: repoPath, ...await step({ dir: repoPath, env: gitEnv }, repo) };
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

const errorText = (err: unknown): string => (err instanceof Error ? err.message : String(err)).trim();

/** Run git in the private tree and return its output. */
type TreeGit = (args: string[], timeout?: number) => Promise<string>;

function treeGit(tree: PrivateWorktree): TreeGit {
  return async (args, timeout = 10_000) =>
    (await execFileAsync('git', args, { cwd: tree.dir, encoding: 'utf-8', timeout, maxBuffer: 64 * 1024 * 1024, env: tree.env })).stdout;
}

const updateOneRepo: RepoStep = async (workspace, { sourceBranch, targetBranch }) => {
  let head: string;
  try {
    // PAN-5754: never act on rebase state this call did not create (HEAD sits mid-rebase too).
    if (await rebaseInProgress(workspace.dir, workspace.env)) return { outcome: 'error', message: REBASE_IN_PROGRESS };
    head = await readHead(workspace);
  } catch (err) {
    return { outcome: 'error', message: `Failed to read rebase state: ${errorText(err)}` };
  }
  try {
    return await withPrivateWorktree(workspace, head, async (tree) => {
      let target: string;
      try {
        target = await tree.fetch(targetBranch);
      } catch (err) {
        return { outcome: 'error', message: `Failed to fetch origin/${targetBranch}: ${errorText(err)}` };
      }
      const git = treeGit(tree);
      const message = `Merge remote-tracking branch 'origin/${targetBranch}' into ${sourceBranch}`;
      const merge = await mergeInPrivateWorktree(tree, target, { message });
      if (merge.kind === 'up-to-date') return { outcome: 'already-current', head };
      if (merge.kind === 'failed') {
        if (merge.files.length === 0) return { outcome: 'error', message: `Merge failed: ${merge.stderr.trim()}` };
        const conflictFiles = merge.files.filter((file) => !isPlanningFile(file));
        if (conflictFiles.length > 0) return { outcome: 'conflict', message: `Merge conflicts: ${conflictFiles.join(', ')}`, conflictFiles };
        await resolvePlanningConflicts(git, merge.files, message);
      }
      const updated = merge.kind === 'merged' ? merge.head : await readHead(tree);
      const changed = (await git(['diff', '--name-only', '--no-renames', '-z', head, updated], 60_000)).split('\0');
      await moveWorkspace(workspace, head, updated);
      return { outcome: 'updated', head: updated, lockfileChanged: changed.some((file) => LOCKFILES.has(basename(file))) };
    });
  } catch (err) {
    return { outcome: 'error', message: `Update failed: ${errorText(err)}` };
  }
};

async function pushOneRepo(
  workspace: Required<WorkspaceRepository>,
  { sourceBranch }: MergeSetRepoState,
  head: string,
): ReturnType<RepoStep> {
  const moved = async () => await readHead(workspace) !== head;
  const refused = { outcome: 'error', message: 'The workspace got a new commit meanwhile, which was not pushed; run pan done again.' } as const;
  try {
    if (await moved()) return refused;
    return await withPrivateWorktree(workspace, head, async (tree) => {
      const git = treeGit(tree);
      // A new branch has no remote ref yet; the plain push below creates it.
      const remoteHead = await tree.fetch(sourceBranch).catch(() => '');
      if (remoteHead !== head) {
        const lease: string[] = [];
        if (remoteHead) {
          try {
            if (!await isAncestor(git, remoteHead, head)) lease.push(`--force-with-lease=refs/heads/${sourceBranch}:${remoteHead}`);
          } catch (err) {
            return { outcome: 'error', message: `Failed to compare feature history: ${errorText(err)}` };
          }
        }
        await git(['push', ...lease, 'origin', `${head}:refs/heads/${sourceBranch}`], 60_000);
      }
      // A commit made in the workspace since the first check is not on origin.
      if (await moved()) return refused;
      return { outcome: remoteHead === head ? 'already-current' : 'pushed', head };
    });
  } catch (err) {
    return { outcome: 'error', message: `Push failed: ${errorText(err)}` };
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

/**
 * Finish a merge that conflicts only in planning files (`.pan/`, legacy `.planning/`), one whole side per
 * file: line merging would corrupt the JSON files. `--ours` is the feature branch, `--theirs` the target
 * (PAN-6007). `message` is given again, because git's prepared one lists the conflicts.
 */
async function resolvePlanningConflicts(git: TreeGit, files: readonly string[], message: string): Promise<void> {
  // `<mode> <blob> <stage>\t<path>`: stage 2 is the feature branch's copy, stage 3 the target's.
  const stages = new Set((await git(['ls-files', '--unmerged', '-z'])).split('\0').map((entry) => entry.replace(/^\S+ \S+ /, '')));
  for (const file of files) {
    const keepTarget = PROJECT_LEVEL_PAN_PATHS.some((path) => file.startsWith(path));
    if (stages.has(`${keepTarget ? 3 : 2}\t${file}`)) {
      await git(['checkout', keepTarget ? '--theirs' : '--ours', '--', file]);
      await git(['add', '--', file]);
    } else {
      // The kept side deleted the file.
      await git(['rm', '--quiet', '--', file]);
    }
  }
  await git(['commit', '--quiet', '-m', message], 60_000);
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
