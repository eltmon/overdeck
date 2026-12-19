/**
 * Rebase-onto-target helper for `pan done`.
 *
 * Before creating review artifacts (PRs), rebase each repo in the merge set
 * onto its target branch and push. This absorbs the rebase step into
 * `pan done` so work agents don't have to orchestrate rebase → push →
 * submit as a multi-step task that they sometimes drop partway.
 *
 * Conflict handling:
 *   - `.pan/*` and legacy `.planning/*` files: auto-resolved to the feature
 *     commit's copy, so the branch's planning edits survive (PAN-6007).
 *   - Project-level `.pan/` paths (`TARGET_OWNED_PAN_PATHS`), which are
 *     committed on the target branch: auto-resolved to the target's copy.
 *   - Any other conflicts: abort rebase, surface error, agent resolves manually.
 *
 * PAN-5754: `pan done` runs outside the agent's sandbox, and the workspace's rebase state is
 * agent-writable. It therefore refuses to start while any rebase is in progress, and it runs
 * `rebase --continue` only on the rebase this same call started: the state must name the onto and
 * original head it began with, and its todo may hold nothing but `pick` lines.
 *
 * PAN-6692: the workspace's `.git` file is agent-writable too: in a polyrepo workspace the agent
 * can rename its repository directory and leave a new `.git` there naming a git dir of its own,
 * with its own `origin`, `core.sshCommand` or credential helper. So every git command here runs
 * with `GIT_DIR` set to the git dir found from the project's registered checkout
 * (`trustedGitDir`, shared with `pan task push`) and `GIT_WORK_TREE` set to the workspace
 * repository. A workspace that is not a worktree of the registered checkout is refused.
 */

import { exec, execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { MergeSet } from './merge-set.js';
import { trustedGitDir } from './work/branch-push.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile); // PAN-5702 (F-15): conflicted file names as argv, never through a shell

export interface RebaseResult {
  repoKey: string;
  outcome: 'rebased' | 'already-current' | 'conflict' | 'error';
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
  const resolveGitDir = deps.resolveGitDir ?? ((dir: string, sourceRepoPath: string) => trustedGitDir(dir, sourceRepoPath));
  const results: RebaseResult[] = [];

  for (const repo of mergeSet.repos) {
    const repoPath = mergeSet.workspaceType === 'polyrepo'
      ? join(workspacePath, repo.repoKey)
      : workspacePath;

    if (!existsSync(join(repoPath, '.git'))) {
      results.push({ repoKey: repo.repoKey, outcome: 'already-current', message: 'No .git directory' });
      continue;
    }

    let gitEnv: NodeJS.ProcessEnv;
    try {
      gitEnv = { ...process.env, GIT_DIR: await resolveGitDir(repoPath, repo.repoPath), GIT_WORK_TREE: resolve(repoPath) };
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

async function rebaseOneRepo(
  repoPath: string,
  gitEnv: NodeJS.ProcessEnv,
  sourceBranch: string,
  targetBranch: string,
  repoKey: string
): Promise<RebaseResult> {
  // PAN-5754: never act on rebase state this call did not create (HEAD sits mid-rebase too).
  try {
    if ((await rebaseStateDirs(repoPath, gitEnv)).length > 0) return { repoKey, outcome: 'error', message: REBASE_IN_PROGRESS };
  } catch (err: any) {
    return { repoKey, outcome: 'error', message: `Failed to read rebase state: ${err.message?.trim() || err.message}` };
  }
  try {
    await execAsync(`git fetch origin ${targetBranch}`, {
      cwd: repoPath,
      encoding: 'utf-8',
      timeout: 60000,
      env: gitEnv,
    });
  } catch (err: any) {
    return { repoKey, outcome: 'error', message: `Failed to fetch origin/${targetBranch}: ${err.message?.trim() || err.message}` };
  }

  // Is the branch already rebased onto target?
  let alreadyRebased = false;
  try {
    const { stdout: mergeBase } = await execAsync(
      `git merge-base HEAD origin/${targetBranch}`,
      { cwd: repoPath, encoding: 'utf-8', timeout: 10000, env: gitEnv }
    );
    const { stdout: targetHead } = await execAsync(
      `git rev-parse origin/${targetBranch}`,
      { cwd: repoPath, encoding: 'utf-8', timeout: 10000, env: gitEnv }
    );
    alreadyRebased = mergeBase.trim() === targetHead.trim();
  } catch {
    // If the check fails we just run the rebase.
  }

  if (alreadyRebased) {
    let remoteHead = '';
    try {
      await execAsync(`git fetch origin ${sourceBranch}`, {
        cwd: repoPath,
        encoding: 'utf-8',
        timeout: 60000,
        env: gitEnv,
      });
      const { stdout } = await execAsync(
        `git rev-parse origin/${sourceBranch}`,
        { cwd: repoPath, encoding: 'utf-8', timeout: 10000, env: gitEnv },
      );
      remoteHead = stdout;
    } catch {
      // A new branch has no remote ref yet; the plain push below creates it.
    }

    const { stdout: localHead } = await execAsync(
      'git rev-parse HEAD',
      { cwd: repoPath, encoding: 'utf-8', timeout: 10000, env: gitEnv },
    );
    if (localHead.trim() === remoteHead.trim()) {
      return { repoKey, outcome: 'already-current' };
    }

    let pushMode = '';
    if (remoteHead.trim()) {
      try {
        await execAsync(
          `git merge-base --is-ancestor ${remoteHead.trim()} ${localHead.trim()}`,
          { cwd: repoPath, encoding: 'utf-8', timeout: 10000, env: gitEnv },
        );
      } catch (err) {
        const code = (err as { code?: number | string }).code;
        if (code !== 1 && code !== '1') {
          const message = err instanceof Error ? err.message : String(err);
          return { repoKey, outcome: 'error', message: `Failed to compare feature history: ${message}` };
        }
        pushMode = ` --force-with-lease=refs/heads/${sourceBranch}:${remoteHead.trim()}`;
      }
    }

    try {
      await execAsync(
        `git push${pushMode} origin HEAD:refs/heads/${sourceBranch}`,
        { cwd: repoPath, encoding: 'utf-8', timeout: 60000, env: gitEnv },
      );
      return { repoKey, outcome: 'already-current' };
    } catch (err: any) {
      return { repoKey, outcome: 'error', message: `Push failed: ${err.message?.trim() || err.message}` };
    }
  }

  if (!alreadyRebased) {
    let started: StartedRebase;
    try {
      started = {
        onto: (await execFileAsync('git', ['rev-parse', `origin/${targetBranch}`], { cwd: repoPath, encoding: 'utf-8', timeout: 10000, env: gitEnv })).stdout.trim(),
        origHead: (await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: repoPath, encoding: 'utf-8', timeout: 10000, env: gitEnv })).stdout.trim(),
      };
    } catch (err: any) {
      return { repoKey, outcome: 'error', message: `Failed to read rebase state: ${err.message?.trim() || err.message}` };
    }
    try {
      await execAsync(`git rebase origin/${targetBranch}`, {
        cwd: repoPath,
        encoding: 'utf-8',
        timeout: 120000,
        env: { ...gitEnv, GIT_EDITOR: 'true', OVERDECK_PAN_GIT_OP: '1' },
      });
    } catch (rebaseErr: any) {
      const resolution = await tryResolvePlanningConflicts(repoPath, gitEnv, started);
      if (resolution.refused) {
        await execAsync('git rebase --abort', { cwd: repoPath, env: { ...gitEnv, OVERDECK_PAN_GIT_OP: '1' } }).catch(() => {});
        return { repoKey, outcome: 'error', message: resolution.refused };
      }

      if (!resolution.resolved) {
        await execAsync('git rebase --abort', {
          cwd: repoPath,
          env: { ...gitEnv, OVERDECK_PAN_GIT_OP: '1' },
        }).catch(() => {});

        // Fallback: try merge instead of rebase for non-planning conflicts.
        // Rebasing large branches (many commits) across file conflicts is painful;
        // a single merge commit is acceptable and far safer.
        if (resolution.remainingConflicts.length > 0) {
          try {
            await execAsync(`git merge origin/${targetBranch}`, {
              cwd: repoPath,
              encoding: 'utf-8',
              timeout: 120000,
              env: { ...gitEnv, OVERDECK_PAN_GIT_OP: '1' },
            });
            // Merge succeeded — continue to push below.
            alreadyRebased = false; // mark as needing push
          } catch (mergeErr: any) {
            await execAsync('git merge --abort', { cwd: repoPath, env: gitEnv }).catch(() => {});
            return {
              repoKey,
              outcome: 'conflict',
              message: `Merge conflicts: ${resolution.remainingConflicts.join(', ')}`,
              conflictFiles: resolution.remainingConflicts,
            };
          }
        } else {
          return {
            repoKey,
            outcome: 'error',
            message: `Rebase failed: ${rebaseErr.message?.trim() || rebaseErr.message}`,
          };
        }
      }
    }
  }

  // Push — always, even if already rebased. The agent may have new local commits
  // that were never pushed.
  try {
    await execAsync(
      `git push --force-with-lease origin HEAD:refs/heads/${sourceBranch}`,
      { cwd: repoPath, encoding: 'utf-8', timeout: 60000, env: gitEnv }
    );
  } catch (err: any) {
    return { repoKey, outcome: 'error', message: `Push failed: ${err.message?.trim() || err.message}` };
  }

  return { repoKey, outcome: alreadyRebased ? 'already-current' : 'rebased' };
}

/** Plan artifacts committed directly on the target branch (docs/XBRIEF.md, "Canonical plan state"). */
const TARGET_OWNED_PAN_PATHS = ['.pan/orders/', '.pan/notes/', '.pan/backlog/', '.pan/flywheel/', '.pan/skill-overrides/', '.pan/parked.md'];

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
  started: StartedRebase,
): Promise<{ resolved: boolean; remainingConflicts: string[]; refused?: string }> {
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

    const notOurs = await rebaseStateMismatch(repoPath, gitEnv, started);
    if (notOurs) return { resolved: false, remainingConflicts: [], refused: notOurs };

    for (const { status, file } of conflicts) {
      const keepTarget = TARGET_OWNED_PAN_PATHS.some((path) => file.startsWith(path));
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
      env: { ...gitEnv, GIT_EDITOR: 'true', OVERDECK_PAN_GIT_OP: '1' },
    });

    return { resolved: true, remainingConflicts: [] };
  } catch {
    return { resolved: false, remainingConflicts: ['(error checking rebase status)'] };
  }
}

interface StartedRebase {
  /** `origin/<target>` when this call started its rebase. */
  onto: string;
  /** HEAD when this call started its rebase. */
  origHead: string;
}

const REBASE_IN_PROGRESS =
  'A rebase is already in progress in this workspace. pan done continues only a rebase it starts itself: finish it or run git rebase --abort, then run pan done again.';

/** The rebase state directories that exist in the repo's git dir (`rebase-merge`, `rebase-apply`). */
async function rebaseStateDirs(repoPath: string, gitEnv: NodeJS.ProcessEnv): Promise<string[]> {
  const found: string[] = [];
  for (const name of ['rebase-merge', 'rebase-apply']) {
    const { stdout } = await execFileAsync('git', ['rev-parse', '--path-format=absolute', '--git-path', name], { cwd: repoPath, encoding: 'utf-8', timeout: 10000, env: gitEnv });
    const dir = stdout.trim();
    if (dir && await stat(dir).then(() => true, () => false)) found.push(dir);
  }
  return found;
}

/** Why the current rebase state is not the one `started` began, or null when it is. */
async function rebaseStateMismatch(repoPath: string, gitEnv: NodeJS.ProcessEnv, started: StartedRebase): Promise<string | null> {
  const notOurs = 'Refused to continue a rebase that pan done did not start in this call; the rebase was aborted.';
  const dirs = await rebaseStateDirs(repoPath, gitEnv);
  const dir = dirs.length === 1 && dirs[0]!.endsWith('rebase-merge') ? dirs[0]! : null;
  if (dir === null) return notOurs;
  const read = (file: string) => readFile(join(dir, file), 'utf-8').then((text) => text.trim(), () => null);
  const [onto, origHead, todo] = await Promise.all([read('onto'), read('orig-head'), read('git-rebase-todo')]);
  if (onto !== started.onto || origHead !== started.origHead || todo === null) return notOurs;
  const steps = todo.split('\n').map((line) => line.trim()).filter((line) => line !== '' && !line.startsWith('#'));
  return steps.every((line) => /^(?:pick|p) [0-9a-f]{7,64}(?: |$)/.test(line)) ? null : notOurs;
}
