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
 *   feature branch tips (local and `origin/`), nothing else.
 * - The polyrepo wrapper has no remote, target or feature branch: Overdeck
 *   commits its `.gitignore` and pipeline records there. Any of its commits
 *   that touches another path keeps it.
 *
 * Fail closed: a git call that fails or times out is a reason to keep.
 */
import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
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

/** Which branches hold a checkout's commits once the reap has run. */
export interface CheckoutBranches {
  /** The branch the work merged into (`main`). */
  targetBranch: string;
  /** The branch whose merge the reaper proved (`feature/<id>`). */
  sourceBranch: string;
}

export type CheckoutRole =
  | { kind: 'member'; branches: CheckoutBranches }
  | { kind: 'wrapper' };

async function git(dir: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', ['--no-optional-locks', ...args], {
    cwd: dir, encoding: 'utf-8', timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER,
  });
  return stdout;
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

/** The refs that hold a member checkout's commits, of those that exist. */
async function holdingRefs(dir: string, branches: CheckoutBranches): Promise<{ target: string[]; source: string[] }> {
  const existing = new Set(lines(await git(dir, [
    'for-each-ref', '--format=%(refname)',
    `refs/remotes/origin/${branches.targetBranch}`, `refs/heads/${branches.targetBranch}`,
    `refs/heads/${branches.sourceBranch}`, `refs/remotes/origin/${branches.sourceBranch}`,
  ])));
  const pick = (branch: string) => [`refs/remotes/origin/${branch}`, `refs/heads/${branch}`].filter((ref) => existing.has(ref));
  return { target: pick(branches.targetBranch), source: pick(branches.sourceBranch) };
}

async function memberUnheldReason(dir: string, branches: CheckoutBranches): Promise<string | null> {
  const refs = await holdingRefs(dir, branches);
  if (refs.target.length === 0) {
    return `cannot tell which commits in ${dir} are kept: no ${branches.targetBranch} or origin/${branches.targetBranch} ref`;
  }
  const commits = lines(await git(dir, ['rev-list', 'HEAD', '--not', ...refs.target, ...refs.source]));
  if (commits.length === 0) return null;
  let head = 'HEAD';
  try {
    head = `branch ${(await git(dir, ['symbolic-ref', '--short', '-q', 'HEAD'])).trim()}`;
  } catch {
    head = 'detached HEAD';
  }
  return `${head} in ${dir} holds ${commits.length} commit(s) on neither ${branches.targetBranch} nor ${branches.sourceBranch}: ${listCommits(commits)}`;
}

async function wrapperUnheldReason(dir: string): Promise<string | null> {
  // `--format=%x00%H` marks each commit; the paths it touches follow it.
  const log = await git(dir, ['log', '--no-renames', '--format=%x00%H', '--name-only', 'HEAD', '--not', '--remotes']);
  const commits: string[] = [];
  for (const block of log.split('\0').filter((entry) => entry.trim())) {
    const [sha, ...paths] = lines(block);
    if (paths.some((path) => path !== '.gitignore' && !isStatePlanePath(path))) commits.push(sha);
  }
  if (commits.length === 0) return null;
  return `the workspace repo ${dir} holds ${commits.length} local commit(s) beyond its .gitignore and pipeline records: ${listCommits(commits)}`;
}

/** Why the checkout at `dir` holds committed work the reap would lose, or null. */
export async function findUnheldCommitWork(dir: string, role: CheckoutRole | null): Promise<string | null> {
  try {
    const gitDir = (await git(dir, ['rev-parse', '--absolute-git-dir'])).trim();
    for (const [marker, operation] of IN_PROGRESS_MARKERS) {
      if (existsSync(join(gitDir, marker))) return `${operation} is in progress in ${dir} (${marker})`;
    }
    try {
      await git(dir, ['rev-parse', '--verify', '--quiet', 'HEAD^{commit}']);
    } catch (err) {
      // Exit 1 without a timeout: HEAD has no commit yet, so nothing is lost.
      if ((err as { code?: unknown; killed?: unknown }).code === 1 && !(err as { killed?: unknown }).killed) return null;
      throw err;
    }
    if (!role) return `cannot tell which branch holds the commits in ${dir}`;
    return role.kind === 'wrapper' ? await wrapperUnheldReason(dir) : await memberUnheldReason(dir, role.branches);
  } catch (err) {
    return `cannot check the commits in ${dir}: ${firstLine(err)}`;
  }
}
