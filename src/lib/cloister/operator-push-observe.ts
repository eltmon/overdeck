/**
 * PAN-7128 WI-13: observe the operator's push and align the workspace with it.
 *
 * A push is observed when origin has a commit for the branch and it differs
 * from the remote tip recorded when `pan done` opened the wait (D-11): this
 * holds for a squash, a rebase and a force-push, and compares no content.
 *
 * For an observed repository whose HEAD is still the recorded head and whose
 * tracked tree is clean, the per-item commits are saved under
 * `refs/overdeck/local/<issue>/<head>` and the workspace is reset to the
 * pushed commit, because the pushed commit is what reviewers see (D-12). When
 * the agent committed after `pan done`, nothing moves and the answer says how
 * to merge. Without an open wait, a branch origin lacks, or a HEAD with commits
 * origin lacks, is still waiting for the operator.
 *
 * A remote read that fails answers `waiting` with the git error and journals
 * nothing; it is never `settled`. All git runs with the roots' trusted
 * environments (`resolveTrustedWorkspaceRepoRoots`).
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { resolveTrustedWorkspaceRepoRoots, type TrustedWorkspaceRepoRoot } from '../git/trusted-git-env.js';
import { isOverdeckWorkspaceRuntimePath, parsePorcelainStatusPaths } from '../state-plane.js';
import { readOperatorPushWait, WORK_PATHSPECS, type OperatorPushRepo } from './operator-push-wait.js';
import { appendPipelineEntry } from './pipeline-journal.js';
import { throughGitDoor } from '../network/git-network.js';

const execFileAsync = promisify(execFile);
const REMOTE_TIMEOUT_MS = 60_000;

export type SettleOperatorPushResult = { kind: 'settled' } | { kind: 'waiting'; message: string };

export interface SettleOperatorPushDeps {
  roots?: (issueId: string, workspacePath: string) => Promise<readonly TrustedWorkspaceRepoRoot[]>;
}

class RemoteReadError extends Error {}

async function git(root: TrustedWorkspaceRepoRoot, args: string[], timeout?: number): Promise<string> {
  const run = () => execFileAsync('git', args, { cwd: root.dir, env: root.gitEnv, encoding: 'utf-8', ...(timeout ? { timeout } : {}) });
  const { stdout } = await (args[0] === 'fetch' || args[0] === 'ls-remote' ? throughGitDoor(root.dir, args, run) : run());
  return stdout.trim();
}

async function succeeds(root: TrustedWorkspaceRepoRoot, args: string[]): Promise<boolean> {
  try {
    await git(root, args);
    return true;
  } catch {
    return false;
  }
}

function firstLine(error: unknown): string {
  const stderr = (error as { stderr?: unknown }).stderr;
  const text = typeof stderr === 'string' && stderr.trim() ? stderr : error instanceof Error ? error.message : String(error);
  return text.trim().split('\n')[0] ?? 'git failed';
}

async function trackingTip(root: TrustedWorkspaceRepoRoot, branch: string): Promise<string | null> {
  return (await git(root, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`]).catch(() => '')) || null;
}

/** origin's commit for `branch`, or null when origin has none. Throws RemoteReadError when origin cannot be read. */
async function lsRemoteTip(root: TrustedWorkspaceRepoRoot, branch: string): Promise<string | null> {
  try {
    const line = await git(root, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`], REMOTE_TIMEOUT_MS);
    return line ? line.split(/\s+/)[0] ?? null : null;
  } catch (error) {
    throw new RemoteReadError(`could not read origin's ${branch} in ${root.dir}: ${firstLine(error)}`);
  }
}

/** The remote tip for a waiting repository: the tracking ref when it already moved, else `ls-remote`. */
async function observedTip(root: TrustedWorkspaceRepoRoot, repo: OperatorPushRepo): Promise<string | null> {
  const local = await trackingTip(root, repo.branch);
  if (local && local !== repo.remoteTip) return local;
  return lsRemoteTip(root, repo.branch);
}

async function fetchBranch(root: TrustedWorkspaceRepoRoot, branch: string): Promise<void> {
  try {
    await git(root, ['fetch', '--quiet', 'origin', `+refs/heads/${branch}:refs/remotes/origin/${branch}`], REMOTE_TIMEOUT_MS);
  } catch (error) {
    throw new RemoteReadError(`could not fetch origin's ${branch} in ${root.dir}: ${firstLine(error)}`);
  }
}

/** `retry`: nothing was done, so the push stays pending and the next settle tries again. */
interface Alignment { aligned: boolean; message?: string; retry?: boolean }

/**
 * Any uncommitted change to a tracked file, except Overdeck's own runtime files under `.pan/` and
 * `.overdeck/` (project memory counts). Stricter than the `pan done` preflight, which also skips the
 * generated harness (`dev/`, `.devcontainer/`): a reset must never run over a tracked file's edit.
 */
async function hasUncommittedWork(root: TrustedWorkspaceRepoRoot): Promise<boolean> {
  // Untrimmed: porcelain status codes start with a space.
  const { stdout } = await execFileAsync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root.dir, env: root.gitEnv, encoding: 'utf-8' });
  return parsePorcelainStatusPaths(stdout).some((path) => !isOverdeckWorkspaceRuntimePath(path));
}

async function align(issueId: string, root: TrustedWorkspaceRepoRoot, repo: OperatorPushRepo, tip: string): Promise<Alignment> {
  const head = await git(root, ['rev-parse', 'HEAD']);
  // The operator squashed and pushed from this workspace: it already is the pushed commit.
  if (head === tip) return { aligned: true };
  if (head !== repo.head) {
    return {
      aligned: false,
      message: `Your push replaced commits the workspace has built on. Merge origin/${repo.branch} into the workspace, then run pan done ${issueId} again.`,
    };
  }
  if (await hasUncommittedWork(root)) {
    return { aligned: false, retry: true, message: `Your push of ${repo.branch} arrived, but ${root.dir} has uncommitted changes to tracked files. Commit or discard them; Overdeck then moves the workspace to your push.` };
  }
  if (await succeeds(root, ['merge-base', '--is-ancestor', tip, 'HEAD'])) return { aligned: false };
  await git(root, ['update-ref', `refs/overdeck/local/${issueId.toLowerCase()}/${head}`, head]);
  await git(root, ['reset', '--hard', tip]);
  return { aligned: true };
}

function rootFor(roots: readonly TrustedWorkspaceRepoRoot[], repo: OperatorPushRepo): TrustedWorkspaceRepoRoot | undefined {
  return roots.find((root) => root.repoKey === repo.repoKey) ?? roots.find((root) => root.dir === repo.dir);
}

async function settleOpenWait(
  issueId: string,
  workspacePath: string,
  repos: readonly OperatorPushRepo[],
  roots: readonly TrustedWorkspaceRepoRoot[],
): Promise<SettleOperatorPushResult> {
  const observed: Array<{ root: TrustedWorkspaceRepoRoot; repo: OperatorPushRepo; tip: string }> = [];
  const pending: OperatorPushRepo[] = [];
  for (const repo of repos) {
    const root = rootFor(roots, repo);
    if (!root) return { kind: 'waiting', message: `The workspace has no repository ${repo.repoKey} to check for your push.` };
    const tip = await observedTip(root, repo);
    if (tip && tip !== repo.remoteTip) observed.push({ root, repo, tip });
    else pending.push(repo);
  }
  const messages: string[] = [];
  const results: Array<{ repoKey: string; remoteTip: string; aligned: boolean }> = [];
  for (const { root, repo, tip: seenTip } of observed) {
    await fetchBranch(root, repo.branch);
    // Align with what the fetch brought, not with an older tracking ref.
    const tip = (await trackingTip(root, repo.branch)) ?? seenTip;
    // The fetch shows origin still at the tip pan done saw: the moved tracking ref was stale.
    if (tip === repo.remoteTip) {
      pending.push(repo);
      continue;
    }
    const alignment = await align(issueId, root, repo, tip);
    if (alignment.message) messages.push(alignment.message);
    // A dirty workspace keeps the push pending, so a later settle aligns it once the tree is clean.
    if (!alignment.retry) results.push({ repoKey: repo.repoKey, remoteTip: tip, aligned: alignment.aligned });
  }
  if (results.length > 0) {
    appendPipelineEntry(workspacePath, { type: 'operator.push-observed', issueId, source: 'operator-push-observe', data: { repos: results } });
  }
  for (const repo of pending) messages.push(`Waiting for your push of ${repo.branch} in ${repo.dir}.`);
  return messages.length > 0 ? { kind: 'waiting', message: messages.join('\n') } : { kind: 'settled' };
}

/** True when the root's branch differs from origin/<target> in the issue's work (`WORK_PATHSPECS`, as `pan done` reads it). */
async function rootHasWork(root: TrustedWorkspaceRepoRoot): Promise<boolean> {
  for (const pathspec of WORK_PATHSPECS) {
    try {
      await git(root, ['diff', '--quiet', `origin/${root.targetBranch}...HEAD`, '--', ...pathspec]);
    } catch (error) {
      if ((error as { code?: unknown }).code === 1) return true;
      throw error;
    }
  }
  return false;
}

async function settleWithoutWait(issueId: string, roots: readonly TrustedWorkspaceRepoRoot[]): Promise<SettleOperatorPushResult> {
  const unpushed = `The branch has commits the operator has not pushed; run \`pan done ${issueId}\`.`;
  for (const root of roots) {
    // A repository the issue never changed was never asked to be pushed (pan done records only changed ones).
    if (!(await rootHasWork(root))) continue;
    const tip = await lsRemoteTip(root, root.sourceBranch);
    if (!tip) return { kind: 'waiting', message: unpushed };
    await fetchBranch(root, root.sourceBranch);
    const ahead = Number.parseInt(await git(root, ['rev-list', '--count', `${tip}..HEAD`]), 10) || 0;
    if (ahead > 0) return { kind: 'waiting', message: unpushed };
  }
  return { kind: 'settled' };
}

/** Whether the operator's push has landed for every repository; aligns the workspace with it when it has. */
export async function settleOperatorPush(
  issueId: string,
  workspacePath: string,
  deps: SettleOperatorPushDeps = {},
): Promise<SettleOperatorPushResult> {
  try {
    const roots = await (deps.roots ?? resolveTrustedWorkspaceRepoRoots)(issueId, workspacePath);
    const wait = readOperatorPushWait(workspacePath);
    if (wait?.status === 'push') return await settleOpenWait(issueId, workspacePath, wait.repos, roots);
    return await settleWithoutWait(issueId, roots);
  } catch (error) {
    return { kind: 'waiting', message: error instanceof RemoteReadError ? error.message : `Could not check the push for ${issueId}: ${firstLine(error)}` };
  }
}
