/**
 * PAN-6734: delete a local branch without `git branch -d/-D`.
 *
 * `git branch -D` rewrites the shared `config` (rename over it) on every call, even when the
 * branch has no `branch.<name>` section, and a rename over the file detaches a sandboxed agent's
 * read-only mount of it (see `config-in-place.ts`). Here the ref goes with
 * `git update-ref -d refs/heads/<name> <old-sha>` (which also drops its reflog), and a
 * `branch.<name>` section is removed in place, only when one exists.
 *
 * Git's refusals are kept as outcomes: a branch checked out in any worktree is not deleted, and
 * without `force` a branch not merged into its upstream (or HEAD when it has none) is not deleted.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { editGitConfigFileInPlace, gitConfigFiles } from './config-in-place.js';
import { hostGitEnv } from './folder-git.js';
import { withoutRepositoryVariables } from './host-git-dir.js';
import { worktreeAdminDir } from './worktree-admin.js';

const execFileAsync = promisify(execFile);

export type BranchDeleteOutcome =
  | 'deleted'
  /** No `refs/heads/<name>`. */
  | 'absent'
  /** A worktree has it checked out (git's "used by worktree"). */
  | 'checked-out'
  /** Without `force`: not merged into its upstream, or HEAD when it has none. */
  | 'not-merged';

export interface DeleteLocalBranchOptions {
  /** `git branch -D` semantics; without it, `git branch -d` (merged branches only). */
  force?: boolean;
  /** PAN-6702's trusted git environment, when the caller has one; `hostGitEnv` of the repository by default. */
  env?: NodeJS.ProcessEnv;
}

async function git(repo: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string> {
  return (await execFileAsync('git', args, { cwd: repo, encoding: 'utf-8', ...(env ? { env } : {}) })).stdout;
}

async function gitOk(repo: string, args: string[], env?: NodeJS.ProcessEnv): Promise<string | null> {
  return git(repo, args, env).then((stdout) => stdout.trim(), () => null);
}

/** The environment for git in `dir`, which always means the repository of `dir`, also in a git hook (`GIT_DIR`). */
async function repositoryEnv(dir: string): Promise<NodeJS.ProcessEnv> {
  return await hostGitEnv(dir) ?? withoutRepositoryVariables();
}

async function checkedOut(repo: string, ref: string, env?: NodeJS.ProcessEnv): Promise<boolean> {
  const listing = await git(await worktreeAdminDir(repo, env), ['worktree', 'list', '--porcelain'], withoutRepositoryVariables());
  return listing.split('\n').some((line) => line === `branch ${ref}`);
}

/** Delete the local branch `branch` of the repository at `repo`, never replacing its config file. */
export async function deleteLocalBranch(
  repo: string,
  branch: string,
  options: DeleteLocalBranchOptions = {},
): Promise<BranchDeleteOutcome> {
  const env = options.env ?? await repositoryEnv(repo);
  const ref = `refs/heads/${branch}`;
  const sha = await gitOk(repo, ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], env);
  if (!sha) return 'absent';
  if (await checkedOut(repo, ref, env)) return 'checked-out';
  if (!options.force) {
    // `@{upstream}` takes the short branch name; `refs/heads/<b>@{upstream}` never resolves.
    const target = (await gitOk(repo, ['rev-parse', '--verify', '--quiet', `${branch}@{upstream}`], env)) ?? 'HEAD';
    if ((await gitOk(repo, ['merge-base', '--is-ancestor', sha, target], env)) === null) return 'not-merged';
  }
  await git(repo, ['update-ref', '-d', ref, sha], env);
  try {
    await editGitConfigFileInPlace((await gitConfigFiles(repo, env)).local, [{ op: 'remove-section', section: `branch.${branch}` }]);
  } catch (error) {
    // The branch is gone; a leftover `branch.<name>` section only names an upstream for it.
    console.warn(`[branch-delete] deleted ${branch} but kept its branch.${branch} config section: ${(error as Error).message}`);
  }
  return 'deleted';
}

/**
 * `git branch -m <from> <to>` without replacing the config file: create `<to>` at `<from>`'s
 * commit, point every worktree that has `<from>` checked out at `<to>`, delete `<from>`, and rename
 * its `branch.<from>` section in place. `<from>`'s reflog is not carried over. Throws when `<from>`
 * is missing or `<to>` exists, as git does.
 */
export async function renameLocalBranch(repo: string, from: string, to: string): Promise<void> {
  const env = await repositoryEnv(repo);
  const fromRef = `refs/heads/${from}`;
  const toRef = `refs/heads/${to}`;
  const sha = await gitOk(repo, ['rev-parse', '--verify', '--quiet', `${fromRef}^{commit}`], env);
  if (!sha) throw new Error(`cannot rename ${from}: no such branch`);
  // The empty old value makes update-ref refuse an existing <to>.
  await git(repo, ['update-ref', '-m', `branch: renamed ${fromRef} to ${toRef}`, toRef, sha, ''], env);
  const listing = await git(await worktreeAdminDir(repo, env), ['worktree', 'list', '--porcelain'], withoutRepositoryVariables());
  let worktree: string | null = null;
  for (const line of listing.split('\n')) {
    if (line.startsWith('worktree ')) worktree = line.slice('worktree '.length);
    else if (line === `branch ${fromRef}` && worktree) await git(worktree, ['symbolic-ref', 'HEAD', toRef], await repositoryEnv(worktree)); // each has its own git dir
  }
  await git(repo, ['update-ref', '-d', fromRef, sha], env);
  await editGitConfigFileInPlace((await gitConfigFiles(repo, env)).local, [{ op: 'rename-section', from: `branch.${from}`, to: `branch.${to}` }]);
}
