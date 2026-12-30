/**
 * PAN-6131: push an issue's own branches from the host, for `pan task push`.
 *
 * An isolated agent's sandbox denies `~/.ssh` and the ssh agent socket, so its own `git push` to
 * an ssh remote fails, and `pan task done` (which requires a pushed branch) can never close an
 * item. `pan task push` is a forwarded verb: the dashboard runs it on the host, where the
 * operator's ssh key and credential helpers work, so the key never enters the sandbox.
 *
 * The host push must not trust anything the agent can write. The workspace's `.git` file is
 * agent-writable, and git run through it would read whatever config (`core.sshCommand`, a
 * credential helper) the agent points it at. So each repository's git dir is found from the
 * project's registered checkout: its common dir, then the `worktrees/<name>` entry whose
 * `gitdir` names this workspace and whose `commondir` leads back to that common dir. Both of
 * those files are write-denied to the agent. Git then runs with `--git-dir` set to that entry.
 *
 * Only the repository's current branch is pushed, and only when it is the issue's own branch
 * (`feature/<issue>`, `strike/<issue>`, a `-<suffix>` of either, or the repo's configured source
 * branch) and never its target branch or `main`/`master`. The push names an explicit refspec,
 * so `push.default` and branch config cannot redirect it, and it is never forced.
 *
 * It never sets the upstream (`--set-upstream`): git writes `config` by renaming a lock file over
 * it, and a host rename over the file the sandbox mounts read-only detaches that mount, so the
 * still-running agent could then write the shared `config` (probed with bubblewrap, 2026-12-18).
 * `pan task done` falls back to `origin/<branch>`, which the push updates, when there is none.
 *
 * PAN-6114: a push that would carry only bookkeeping (`.pan/**`, `.overdeck/memory/**`) is held.
 * It would restart the PR's CI and move HEAD under a running verification for no code change. The
 * commits go out with the next code push or with `pan done`, which pushes the branch itself.
 */
import { execFile } from 'node:child_process';
import { readdir, readFile, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';

import { isBookkeepingOnlyDiff } from '../cloister/bookkeeping-paths.js';
import { operatorPushRefusal } from '../projects/push-policy.js';
import { ticketTextRefusal } from './ticket-text-check.js';

import { pinnedGitEnv } from '../git/host-git-dir.js';
import { isAdoptedBranch } from '../workspace-manager/issue-members.js';
import { execFileRead } from '../spawn-helper/client.js';

const execFileAsync = promisify(execFile);

export const BRANCH_PUSH_TIMEOUT_MS = 120_000;

/** One repository of the issue workspace to push. */
export interface BranchPushRepo {
  repoKey: string;
  /** The repository checkout inside the workspace. */
  dir: string;
  /** The project's registered checkout of this repository (operator-owned). */
  sourceRepoPath: string;
  sourceBranch: string;
  targetBranch: string;
}

export interface BranchPushOutcome {
  repoKey: string;
  dir: string;
  branch: string | null;
  ok: boolean;
  /** PAN-6114: nothing was pushed, because only bookkeeping commits were waiting. */
  held?: boolean;
  /** git's output on success, or why the push was refused or failed. */
  message: string;
}

/** Runs git with `args`; resolves stdout+stderr, rejects with the failure. */
export type BranchPushGit = (args: readonly string[], options?: { timeoutMs?: number; env?: NodeJS.ProcessEnv }) => Promise<string>;

const defaultGit: BranchPushGit = async (args, options = {}) => {
  const { stdout, stderr } = await execFileAsync('git', [...args], {
    encoding: 'utf8',
    env: options.env,
    timeout: options.timeoutMs ?? 30_000,
  });
  return `${stdout}${stderr}`.trim();
};

/** `trustedGitDir` only asks `rev-parse`, so this may start in the spawn helper (PAN-7253). A push never does. */
const readGit: BranchPushGit = async (args, options = {}) => {
  const { stdout, stderr } = await execFileRead('git', args, { env: options.env, timeout: options.timeoutMs ?? 30_000 });
  return `${stdout}${stderr}`.trim();
};

const PROTECTED_BRANCHES: ReadonlySet<string> = new Set(['main', 'master']);

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Why `branch` may not be pushed for `issueId`, or null when it may. */
export function branchPushRefusal(branch: string | null, issueId: string, repo: Pick<BranchPushRepo, 'sourceBranch' | 'targetBranch'>): string | null {
  if (branch === null) return 'HEAD is detached; check out the issue branch first';
  if (branch === repo.targetBranch || PROTECTED_BRANCHES.has(branch)) {
    return `${branch} is a target branch; agents push only their own issue branch`;
  }
  if (branch === repo.sourceBranch) return null;
  const own = new RegExp(`^(?:feature|strike)/${escapeRegExp(issueId.toLowerCase())}(?:-[A-Za-z0-9._-]+)?$`);
  if (own.test(branch)) return null;
  return `${branch} is not ${issueId}'s branch (expected ${repo.sourceBranch} or strike/${issueId.toLowerCase()})`;
}

async function real(path: string): Promise<string | null> {
  try {
    return await realpath(path);
  } catch {
    return null;
  }
}

async function readPointer(file: string): Promise<string | null> {
  try {
    const text = (await readFile(file, 'utf8')).trim();
    if (!text) return null;
    return isAbsolute(text) ? text : resolve(dirname(file), text);
  } catch {
    return null;
  }
}

/**
 * The git dir of the checkout at `dir`, found from the registered checkout at `sourceRepoPath`
 * and never from `dir/.git`. Throws when `dir` is not a worktree of that repository.
 */
export async function trustedGitDir(dir: string, sourceRepoPath: string, git: BranchPushGit = readGit): Promise<string> {
  const common = await real((await git(['-C', sourceRepoPath, 'rev-parse', '--path-format=absolute', '--git-common-dir'])).trim());
  if (common === null) throw new Error(`cannot read the git dir of ${sourceRepoPath}`);
  const target = await real(dir);
  if (target === null) throw new Error(`${dir} does not exist`);
  if (target === (await real(sourceRepoPath))) return common;

  let names: string[];
  try {
    names = (await readdir(join(common, 'worktrees'))).sort();
  } catch {
    names = [];
  }
  for (const name of names) {
    const admin = join(common, 'worktrees', name);
    const gitdirFile = await readPointer(join(admin, 'gitdir'));
    if (gitdirFile === null || (await real(dirname(gitdirFile))) !== target) continue;
    const commondir = await readPointer(join(admin, 'commondir'));
    if (commondir === null || (await real(commondir)) !== common) continue;
    return admin;
  }
  throw new Error(`${dir} is not a worktree of ${sourceRepoPath}`);
}

async function currentBranch(gitDir: string, env: NodeJS.ProcessEnv, git: BranchPushGit): Promise<string | null> {
  try {
    const ref = (await git(['--git-dir', gitDir, 'symbolic-ref', '--quiet', 'HEAD'], { env })).trim();
    return ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : null;
  } catch {
    return null;
  }
}

/** Whether everything `branch` has over `origin/<branch>` is bookkeeping. False when it was never pushed. */
async function onlyBookkeepingToPush(gitDir: string, branch: string, env: NodeJS.ProcessEnv, git: BranchPushGit): Promise<boolean> {
  try {
    return isBookkeepingOnlyDiff(await git(['--git-dir', gitDir, 'diff', '--name-only', '--no-renames', '--no-ext-diff', '-z', `refs/remotes/origin/${branch}`, `refs/heads/${branch}`, '--'], { env }));
  } catch {
    return false;
  }
}

async function pushOne(issueId: string, repo: BranchPushRepo, git: BranchPushGit): Promise<BranchPushOutcome> {
  const base = { repoKey: repo.repoKey, dir: repo.dir };
  let gitDir: string;
  let env: NodeJS.ProcessEnv;
  try {
    gitDir = await trustedGitDir(repo.dir, repo.sourceRepoPath, git);
    // A linked worktree's record is `<shared git dir>/worktrees/<name>`; the registered checkout's is the shared one.
    const commonDir = basename(dirname(gitDir)) === 'worktrees' ? dirname(dirname(gitDir)) : gitDir;
    env = await pinnedGitEnv({ gitDir, commonDir, workTree: repo.dir });
  } catch (error) {
    return { ...base, branch: null, ok: false, message: (error as Error).message };
  }
  const branch = await currentBranch(gitDir, env, git);
  const refusal = branchPushRefusal(branch, issueId, repo)
    // PAN-6983: Overdeck never pushes an adopted PR's branch.
    ?? (branch !== null && isAdoptedBranch(issueId, branch) ? `${branch} is an adopted PR's branch; Overdeck never pushes it` : null);
  if (refusal !== null) return { ...base, branch, ok: false, message: refusal };
  if (branch !== null && await onlyBookkeepingToPush(gitDir, branch, env, git)) {
    return { ...base, branch, ok: true, held: true, message: 'held: only .pan bookkeeping commits are unpushed; the next code push or `pan done` carries them' };
  }
  const ref = `refs/heads/${branch}`;
  const ticketText = await ticketTextRefusal(issueId, repo.dir, env, ref);
  if (ticketText !== null) return { ...base, branch, ok: false, message: ticketText };
  try {
    // In the shell of an agent `git` is its shim, which refuses a push for a private ticket. The switch says that this is Overdeck's own.
    const output = await git(['--git-dir', gitDir, 'push', 'origin', `${ref}:${ref}`], { timeoutMs: BRANCH_PUSH_TIMEOUT_MS, env: { ...env, OVERDECK_PAN_GIT_OP: '1' } });
    return { ...base, branch, ok: true, message: output };
  } catch (error) {
    const failure = error as Error & { stderr?: string };
    return { ...base, branch, ok: false, message: (failure.stderr || failure.message).trim() };
  }
}

/** Push each repository's issue branch to `origin`, one after another; never throws for a repo. */
export async function pushIssueBranches(issueId: string, repos: readonly BranchPushRepo[], git: BranchPushGit = defaultGit): Promise<BranchPushOutcome[]> {
  // PAN-7128: only the operator pushes an operator-push issue's branch; no git runs.
  const policyRefusal = operatorPushRefusal(issueId);
  if (policyRefusal) return repos.map((repo) => ({ repoKey: repo.repoKey, dir: repo.dir, branch: null, ok: false, message: policyRefusal }));
  const outcomes: BranchPushOutcome[] = [];
  for (const repo of repos) outcomes.push(await pushOne(issueId, repo, git));
  return outcomes;
}
