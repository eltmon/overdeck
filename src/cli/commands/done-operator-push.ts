/**
 * `pan done` for an operator-push issue (PAN-7128 WI-12).
 *
 * When the project sets `push_policy: operator`, only the operator pushes the
 * issue's branch and opens its pull request. After the usual preflight checks,
 * `pan done` therefore does not update the branch, push, open a pull request, change the
 * tracker or start review. It records the branch and commits of each
 * repository that has work the target branch lacks in an
 * `operator.push-requested` journal entry (the push wait) and tells the
 * operator what to push. Four outcomes:
 *
 * 1. Repositories with work: open the wait, exit 0.
 * 2. No repository changed and every active item is research or decision:
 *    open a wait with no repositories ("nothing to push"), exit 0.
 * 3. No repository changed because every HEAD is already the remote tip: the
 *    push already happened, so start review, exit 0.
 * 4. Otherwise: nothing to submit, exit 1.
 *
 * It runs no `gh` or `glab` command and writes nothing to the tracker.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import chalk from 'chalk';

import { emitActivityEntry, emitActivityTts } from '../../lib/activity-logger.js';
import { operatorPushFix, WORK_PATHSPECS, type OperatorPushRepo, type OperatorPushWait } from '../../lib/cloister/operator-push-wait.js';
import { appendPipelineEntry } from '../../lib/cloister/pipeline-journal.js';
import type { TrustedWorkspaceRepoRoot } from '../../lib/git/trusted-git-env.js';
import { resolvePlanHome } from '../../lib/pan-dir/paths.js';
import { isProjectMemoryPath } from '../../lib/state-plane.js';
import { readApprovedPlan } from '../../lib/xbrief/approved-plan.js';
import { isCommitlessTask } from '../../lib/xbrief/types.js';

const execFileAsync = promisify(execFile);
const COMMIT_LIST_LIMIT = 20;
const PLAN_PATHS = ['.pan', '.overdeck'] as const;

export interface FinishForOperatorPushDeps {
  /** Starts verification and review (`startReviewPipeline` in done.ts). */
  startReview: (issueId: string, comment?: string) => Promise<{ started: boolean; line: string }>;
}

async function git(root: TrustedWorkspaceRepoRoot, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd: root.dir, env: root.gitEnv, encoding: 'utf-8', maxBuffer: 16 * 1024 * 1024 });
  return stdout;
}

/** Exit code 1 means a difference; anything else is an error. */
async function differs(root: TrustedWorkspaceRepoRoot, args: string[]): Promise<boolean> {
  try {
    await git(root, args);
    return false;
  } catch (error) {
    if ((error as { code?: unknown }).code === 1) return true;
    throw error;
  }
}

/** The commit origin has for `branch`: `ls-remote` first, the tracking ref when that fails; null when origin has none. */
async function remoteTipOf(root: TrustedWorkspaceRepoRoot, branch: string): Promise<string | null> {
  try {
    const line = (await git(root, ['ls-remote', '--heads', 'origin', `refs/heads/${branch}`])).trim();
    return line ? line.split(/\s+/)[0] ?? null : null;
  } catch {
    try {
      return (await git(root, ['rev-parse', '--verify', '--quiet', `refs/remotes/origin/${branch}`])).trim() || null;
    } catch {
      return null;
    }
  }
}

interface RootState { repo: OperatorPushRepo; changed: boolean }

async function inspectRoot(issueId: string, root: TrustedWorkspaceRepoRoot): Promise<RootState> {
  const branch = (await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '')).trim();
  if (branch !== root.sourceBranch) {
    throw new Error(`HEAD in ${root.dir} is ${branch ? `on ${branch}` : 'detached'}, not on ${root.sourceBranch}. Switch back to it, then run pan done ${issueId} again.`);
  }
  try {
    await git(root, ['fetch', '--quiet', 'origin', root.targetBranch]);
  } catch (error) {
    console.warn(chalk.yellow(`  ⚠ Could not fetch origin/${root.targetBranch} in ${root.dir}; using the local ref: ${(error as Error).message.split('\n')[0]}`));
  }
  const base = `origin/${root.targetBranch}`;
  let changed = false;
  for (const pathspec of WORK_PATHSPECS) {
    if (!changed) changed = await differs(root, ['diff', '--quiet', `${base}...HEAD`, '--', ...pathspec]);
  }
  const head = (await git(root, ['rev-parse', 'HEAD'])).trim();
  const remoteTip = await remoteTipOf(root, root.sourceBranch);
  const lacking = `origin/${root.sourceBranch}`;
  if (remoteTip) {
    // Bring the tracking ref in line with origin, so a stale one is never read later as the operator's push.
    try {
      await git(root, ['fetch', '--quiet', 'origin', `+refs/heads/${root.sourceBranch}:refs/remotes/origin/${root.sourceBranch}`]);
    } catch (error) {
      throw new Error(`Could not fetch ${lacking} in ${root.dir} (${(error as Error).message.split('\n')[0]}). Check the remote, then run pan done ${issueId} again.`);
    }
    // Origin has commits this workspace lacks (someone pushed from another checkout): the push command
    // would overwrite them, so they are merged first.
    // `differs` is true on exit 1, which --is-ancestor gives for "not an ancestor".
    if (changed && await differs(root, ['merge-base', '--is-ancestor', remoteTip, 'HEAD'])) {
      const missing = (await git(root, ['log', '-n5', '--format=%h %s', `HEAD..${remoteTip}`])).trim().split('\n').filter(Boolean);
      const count = Number.parseInt((await git(root, ['rev-list', '--count', `HEAD..${remoteTip}`])).trim(), 10) || missing.length;
      throw new Error(`${lacking} has ${count} commit(s) this workspace lacks: ${missing.join('; ')}. `
        + `Merge ${lacking} into the workspace (git -C ${root.dir} merge ${lacking}), then run pan done ${issueId} again.`);
    }
  } else {
    await git(root, ['update-ref', '-d', `refs/remotes/origin/${root.sourceBranch}`]).catch(() => undefined);
  }
  const log = await git(root, ['log', `-n${COMMIT_LIST_LIMIT}`, '--format=%H%x1f%s', `${base}..HEAD`]);
  const commits = log.split('\n').filter(Boolean).map((line) => {
    const [sha = '', subject = ''] = line.split('\x1f');
    return { sha, subject };
  });
  const commitCount = Number.parseInt((await git(root, ['rev-list', '--count', `${base}..HEAD`])).trim(), 10) || 0;
  // Curated memory is the issue's work, never a file to leave out.
  const planFiles = (await git(root, ['diff', '--name-only', `${base}...HEAD`, '--', ...PLAN_PATHS])).split('\n')
    .filter((path) => path && !isProjectMemoryPath(path));
  return {
    repo: { repoKey: root.repoKey, dir: root.dir, branch: root.sourceBranch, targetBranch: root.targetBranch, head, remoteTip, commitCount, commits, planFiles },
    changed,
  };
}

/** True when the approved plan's every active item is research or decision; false when it cannot be read. */
export async function everyActiveItemCommitless(issueId: string, workspacePath: string, targetBranch: string): Promise<boolean> {
  try {
    const plan = (await readApprovedPlan({ issueId, planHome: resolvePlanHome(workspacePath), targetBranch })).plan;
    const active = plan.items.filter((item) => item.status !== 'cancelled');
    return active.length > 0 && active.every((item) => isCommitlessTask(plan, item.id));
  } catch {
    return false;
  }
}

/** Every item closed with evidence and no commit: the operator reads the results. Returns the exit code. */
export function finishWithNothingToPush(issueId: string, workspacePath: string, comment: string | undefined): number {
  appendPipelineEntry(workspacePath, { type: 'operator.push-requested', issueId, source: 'pan-done', data: { repos: [], ...(comment ? { comment } : {}) } });
  console.log(operatorPushFix(issueId, { status: 'nothing-to-push', at: new Date().toISOString(), repos: [] }));
  return 0;
}

/** Runs the operator-push close of `pan done`; returns the exit code. */
export async function finishForOperatorPush(
  issueId: string,
  workspacePath: string,
  gitRoots: readonly TrustedWorkspaceRepoRoot[],
  comment: string | undefined,
  deps: FinishForOperatorPushDeps,
): Promise<number> {
  let states: RootState[];
  try {
    states = await Promise.all(gitRoots.map((root) => inspectRoot(issueId, root)));
  } catch (error) {
    console.error(chalk.red(`\n✖ ${(error as Error).message}\n`));
    return 1;
  }
  const repos = states.filter((state) => state.changed && state.repo.head !== state.repo.remoteTip).map((state) => state.repo);

  if (repos.length > 0) {
    const wait: OperatorPushWait = { status: 'push', at: new Date().toISOString(), repos };
    appendPipelineEntry(workspacePath, { type: 'operator.push-requested', issueId, source: 'pan-done', data: { repos, ...(comment ? { comment } : {}) } });
    emitActivityEntry({ source: 'work-agent', level: 'info', audience: 'timeline', issueId, message: `${issueId} is ready, waiting for your push` });
    emitActivityTts({ utterance: `${issueId} is ready, waiting for your push`, priority: 2, issueId, source: 'work-agent', eventType: 'workAgent.finished' });
    console.log(chalk.green(`\n✓ ${issueId}: push_policy is operator, so nothing was pushed and no pull request was opened.\n`));
    console.log(operatorPushFix(issueId, wait));
    return 0;
  }

  if (await everyActiveItemCommitless(issueId, workspacePath, gitRoots[0]?.targetBranch ?? 'main')) {
    return finishWithNothingToPush(issueId, workspacePath, comment);
  }

  if (states.length > 0 && states.every((state) => state.repo.remoteTip !== null && state.repo.head === state.repo.remoteTip)) {
    console.log(chalk.green(`\n✓ ${issueId}: the branch is already pushed; starting the review.`));
    console.log((await deps.startReview(issueId, comment)).line);
    return 0;
  }

  console.error(chalk.red(`No repo under ${issueId}'s workspace has commits the target branch does not.`));
  return 1;
}
