/**
 * `pan done` for an issue of a project that stays on this computer (PAN-8021, `push_policy: never`).
 *
 * Nothing is pushed and nobody is asked to push: when the branch has work the local target branch lacks,
 * the review starts at once. No `operator.push-requested` entry is written then, so no push wait opens.
 */
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import chalk from 'chalk';

import { WORK_PATHSPECS } from '../../lib/cloister/operator-push-wait.js';
import type { TrustedWorkspaceRepoRoot } from '../../lib/git/trusted-git-env.js';
import { everyActiveItemCommitless, finishWithNothingToPush, type FinishForOperatorPushDeps } from './done-operator-push.js';

const execFileAsync = promisify(execFile);

async function git(root: TrustedWorkspaceRepoRoot, args: string[]): Promise<string> {
  return (await execFileAsync('git', args, { cwd: root.dir, env: root.gitEnv, encoding: 'utf-8' })).stdout.trim();
}

/** Whether the branch has work outside `.pan` and `.overdeck` that the local target lacks. */
async function hasWork(root: TrustedWorkspaceRepoRoot): Promise<boolean> {
  for (const pathspec of WORK_PATHSPECS) {
    try {
      await git(root, ['diff', '--quiet', `refs/heads/${root.targetBranch}...HEAD`, '--', ...pathspec]);
    } catch (error) {
      // Exit code 1 means a difference; anything else is an error.
      if ((error as { code?: unknown }).code === 1) return true;
      throw error;
    }
  }
  return false;
}

/** Runs the stays-local close of `pan done` in the issue's one repository; returns the exit code. */
export async function finishForStaysLocal(
  issueId: string,
  workspacePath: string,
  root: TrustedWorkspaceRepoRoot,
  comment: string | undefined,
  deps: FinishForOperatorPushDeps,
): Promise<number> {
  try {
    const branch = await git(root, ['symbolic-ref', '--quiet', '--short', 'HEAD']).catch(() => '');
    if (branch !== root.sourceBranch) {
      throw new Error(`HEAD in ${root.dir} is ${branch ? `on ${branch}` : 'detached'}, not on ${root.sourceBranch}. Switch back to it, then run pan done ${issueId} again.`);
    }
    if (await hasWork(root)) {
      console.log(chalk.green(`\n✓ ${issueId}: this project stays on this computer, so nothing was pushed and no pull request was opened.`));
      console.log((await deps.startReview(issueId, comment)).line);
      return 0;
    }
  } catch (error) {
    console.error(chalk.red(`\n✖ ${(error as Error).message}\n`));
    return 1;
  }
  if (await everyActiveItemCommitless(issueId, workspacePath, root.targetBranch)) {
    return finishWithNothingToPush(issueId, workspacePath, comment);
  }
  console.error(chalk.red(`No commits that ${root.targetBranch} does not have.`));
  return 1;
}
