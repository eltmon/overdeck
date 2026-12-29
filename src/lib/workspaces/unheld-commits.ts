/**
 * PAN-5990: committed work the merged branch does not hold. `git status` is
 * clean for a commit on a detached HEAD, on another branch, or in a rebase,
 * cherry-pick or `git am` paused without conflicts, yet the reaper's forced
 * worktree removal (and its `git branch -D`) loses it. Each check returns why
 * the checkout must be kept, or null.
 *
 * - An operation in progress (`rebase-merge/`, `rebase-apply/`, `MERGE_HEAD`,
 *   `CHERRY_PICK_HEAD`, `REVERT_HEAD`, `BISECT_LOG` in the worktree's own git
 *   dir) always keeps it.
 * - A member checkout keeps it when `git rev-list HEAD --not <target>
 *   <verified branch>` is non-empty: the merge proof covers the target and the
 *   feature branch tips (local and `origin/`), nothing else. A checkout below
 *   a member (a `.swarm/` worktree) is judged by that member's branches only
 *   when it shares the member's repository (`--git-common-dir`); a separate
 *   clone has unknown branches and is kept.
 * - When the repository itself lives inside the workspace folder, its local
 *   refs, other branches and stash die with the folder: only `origin/` refs
 *   hold anything, and every local branch and the stash are judged too.
 * - The polyrepo wrapper has no remote, target or feature branch: Overdeck
 *   commits its `.gitignore` and pipeline records there. Any commit on any of
 *   its branches or in its stash that touches another path keeps it. A merge
 *   commit (every stash entry is one) is judged by what it changed against its
 *   first parent (PAN-6006).
 *
 * Fail closed: a git call that fails or times out is a reason to keep.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { realpath } from 'node:fs/promises';
import { join, sep } from 'node:path';
import { promisify } from 'node:util';

import { isStatePlanePath } from '../state-plane.js';

const execFileAsync = promisify(execFile);
const GIT_TIMEOUT_MS = 30_000;
const GIT_MAX_BUFFER = 32 * 1024 * 1024;
/** How many unheld commits to name in a reason. */
const SHOWN_COMMITS = 5;

const IN_PROGRESS_MARKERS: Array<[string, string]> = [
  ['rebase-merge', 'a rebase'],
  ['rebase-apply', 'a rebase or git am'],
  ['MERGE_HEAD', 'a merge'],
  ['CHERRY_PICK_HEAD', 'a cherry-pick'],
  ['REVERT_HEAD', 'a revert'],
  ['BISECT_LOG', 'a bisect'],
];

/** The git operation somebody has not finished in the checkout with this git dir, or null. */
export function unfinishedOperation(gitDir: string): { marker: string; operation: string } | null {
  const found = IN_PROGRESS_MARKERS.find(([marker]) => existsSync(join(gitDir, marker)));
  return found ? { marker: found[0], operation: found[1] } : null;
}

/** Which branches hold a checkout's commits once the reap has run. */
export interface CheckoutBranches {
  /** The branch the work merged into (`main`). */
  targetBranch: string;
  /** The branch whose merge the reaper proved (`feature/<id>`). */
  sourceBranch: string;
}

export type CheckoutRole =
  /** `rootDir` is the member checkout whose branches apply (the checkout itself, or the one above it). */
  | { kind: 'member'; rootDir: string; branches: CheckoutBranches }
  | { kind: 'wrapper' };

/**
 * PAN-6772: the trusted git environment of a checkout (`trustedGitEnv`), or undefined for plain git
 * (a polyrepo wrapper, which the host initialised).
 */
export type CheckoutGitEnvOf = (dir: string) => NodeJS.ProcessEnv | undefined;

type Git = (dir: string, args: string[]) => Promise<string>;

function gitWith(envOf: CheckoutGitEnvOf): Git {
  return async (dir, args) => {
    const env = envOf(dir);
    const { stdout } = await execFileAsync('git', ['--no-optional-locks', ...args], {
      cwd: dir, encoding: 'utf-8', timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER, ...(env ? { env } : {}),
    });
    return stdout;
  };
}

function lines(stdout: string): string[] {
  return stdout.split('\n').map((line) => line.trim()).filter(Boolean);
}

function firstLine(err: unknown): string {
  return err instanceof Error ? err.message.split('\n')[0] : String(err);
}

function listCommits(commits: string[]): string {
  const shown = commits.slice(0, SHOWN_COMMITS).map((sha) => sha.slice(0, 12)).join(', ');
  return commits.length > SHOWN_COMMITS ? `${shown} and ${commits.length - SHOWN_COMMITS} more` : shown;
}

/** Every stash entry (the ref's tip and its reflog), which die with a repository inside the folder. */
async function stashEntries(git: Git, dir: string): Promise<string[]> {
  if (!(await git(dir, ['for-each-ref', '--format=%(refname)', 'refs/stash'])).trim()) return [];
  return lines(await git(dir, ['log', '--walk-reflogs', '--format=%H', 'refs/stash']));
}

async function commonDir(git: Git, dir: string): Promise<string> {
  return realpath((await git(dir, ['rev-parse', '--path-format=absolute', '--git-common-dir'])).trim());
}

/** The refs that hold a member checkout's commits, of those that exist (only `origin/` ones when local refs die). */
async function holdingRefs(git: Git, dir: string, branches: CheckoutBranches, localRefsSurvive: boolean): Promise<{ target: string[]; source: string[] }> {
  const existing = new Set(lines(await git(dir, [
    'for-each-ref', '--format=%(refname)',
    `refs/remotes/origin/${branches.targetBranch}`, `refs/heads/${branches.targetBranch}`,
    `refs/heads/${branches.sourceBranch}`, `refs/remotes/origin/${branches.sourceBranch}`,
  ])));
  const pick = (branch: string) => [`refs/remotes/origin/${branch}`, ...(localRefsSurvive ? [`refs/heads/${branch}`] : [])]
    .filter((ref) => existing.has(ref));
  return { target: pick(branches.targetBranch), source: pick(branches.sourceBranch) };
}

/**
 * PAN-7304: the stricter question of a caller that has no merge proof. A commit is then safe on any `origin/`
 * branch, never on a local one; for the source branch itself, `mergeCovers` may prove it instead.
 */
export interface PushedOnly { mergeCovers: () => Promise<boolean> }
/** PAN-7311: `any-branch` for a caller that judges the branches itself; only a commit on no branch at all is lost. */
export type CommitHolders = PushedOnly | 'any-branch';

async function memberUnheldReason(git: Git, dir: string, role: Extract<CheckoutRole, { kind: 'member' }>, workspacePath: string, heldBy?: CommitHolders): Promise<string | null> {
  const pushedOnly = heldBy === 'any-branch' ? undefined : heldBy;
  const { branches } = role;
  const common = await commonDir(git, dir);
  if (dir !== role.rootDir && common !== await commonDir(git, role.rootDir)) {
    return `cannot tell which branch holds the commits in ${dir}: it is not a worktree of ${role.rootDir}'s repository`;
  }
  const workspace = await realpath(workspacePath);
  const localRefsSurvive = common !== workspace && !common.startsWith(`${workspace}${sep}`);
  const refs = await holdingRefs(git, dir, branches, localRefsSurvive);
  if (refs.target.length === 0 && heldBy !== 'any-branch') {
    return `cannot tell which commits in ${dir} are kept: no ${localRefsSurvive ? `${branches.targetBranch} or ` : ''}origin/${branches.targetBranch} ref`;
  }
  // A repository inside the folder loses every local branch and its stash too.
  const tips = localRefsSurvive ? ['HEAD'] : ['HEAD', '--branches', ...await stashEntries(git, dir)];
  const holders = pushedOnly ? ['--remotes=origin']
    : heldBy === 'any-branch' ? ['--remotes=origin', ...(localRefsSurvive ? ['--branches'] : [])]
      : [...refs.target, ...refs.source];
  const commits = lines(await git(dir, ['rev-list', ...tips, '--not', ...holders]));
  if (commits.length === 0) return null;
  let head = 'HEAD';
  try {
    head = `branch ${(await git(dir, ['symbolic-ref', '--short', '-q', 'HEAD'])).trim()}`;
  } catch {
    head = 'detached HEAD';
  }
  if (heldBy === 'any-branch') return `${head} in ${dir} holds ${commits.length} commit(s) on no branch: ${listCommits(commits)}`;
  if (pushedOnly) {
    if (head === `branch ${branches.sourceBranch}` && await pushedOnly.mergeCovers()) return null;
    return `${head} in ${dir} holds ${commits.length} commit(s) that were never pushed, and no merge covers them: ${listCommits(commits)}`;
  }
  return `${head} in ${dir} holds ${commits.length} commit(s) on neither ${branches.targetBranch} nor ${branches.sourceBranch}: ${listCommits(commits)}`;
}

async function wrapperUnheldReason(git: Git, dir: string): Promise<string | null> {
  // `--format=%x00%H` marks each commit; the paths it touches follow it.
  // `--all` covers every branch and the stash, which die with the folder.
  // PAN-6006: by default `git log` lists no paths for a merge commit, and every
  // stash entry is one; `--diff-merges=first-parent` lists what it changed
  // against its first parent. `--root` lists a root commit's paths even when
  // `log.showRoot` is off.
  const log = await git(dir, [
    'log', '--no-renames', '--format=%x00%H', '--name-only', '--diff-merges=first-parent', '--root',
    '--all', ...await stashEntries(git, dir), '--not', '--remotes',
  ]);
  const commits: string[] = [];
  for (const block of log.split('\0').filter((entry) => entry.trim())) {
    const [sha, ...paths] = lines(block);
    if (paths.some((path) => path !== '.gitignore' && !isStatePlanePath(path))) commits.push(sha);
  }
  if (commits.length === 0) return null;
  return `the workspace repo ${dir} holds ${commits.length} local commit(s) beyond its .gitignore and pipeline records: ${listCommits(commits)}`;
}

/**
 * Why the checkout at `dir`, inside `workspacePath`, holds committed work the reap would lose, or null.
 * `envOf` gives each checkout's git environment (PAN-6772); plain git when it gives none.
 */
export async function findUnheldCommitWork(
  dir: string,
  role: CheckoutRole | null,
  workspacePath: string,
  envOf: CheckoutGitEnvOf = () => undefined,
  heldBy?: CommitHolders,
): Promise<string | null> {
  const git = gitWith(envOf);
  try {
    const gitDir = (await git(dir, ['rev-parse', '--absolute-git-dir'])).trim();
    const unfinished = unfinishedOperation(gitDir);
    if (unfinished) return `${unfinished.operation} is in progress in ${dir} (${unfinished.marker})`;
    try {
      await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    } catch (err) {
      // Exit 1 without a timeout: HEAD has no commit yet, so nothing is lost.
      if ((err as { code?: unknown; killed?: unknown }).code === 1 && !(err as { killed?: unknown }).killed) return null;
      throw err;
    }
    if (!role) return `cannot tell which branch holds the commits in ${dir}`;
    return role.kind === 'wrapper' ? await wrapperUnheldReason(git, dir) : await memberUnheldReason(git, dir, role, workspacePath, heldBy);
  } catch (err) {
    return `cannot check the commits in ${dir}: ${firstLine(err)}`;
  }
}
