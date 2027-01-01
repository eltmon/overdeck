import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { hostGitEnv } from '../git/folder-git.js';
import { workspaceRootGitEnv } from '../git/trusted-git-env.js';
import {
  resolveWorkspaceRepoRoots,
  rootLayout,
  type WorkspaceRepoRoot,
} from '../project-repos.js';
import { isAdoptedMember } from '../workspace-manager/issue-members.js';
import { issuePushPolicy } from '../projects/push-policy.js';
import { ticketTextRefusal } from '../work/ticket-text-check.js';

const execFileAsync = promisify(execFile);
const REVIEW_PUSH_TIMEOUT_MS = 30_000;

export interface ReviewGitCommandOptions {
  cwd: string;
  timeout: number;
  killSignal: NodeJS.Signals;
  env: NodeJS.ProcessEnv;
}

export type ReviewGitRunner = (
  args: string[],
  options: ReviewGitCommandOptions,
) => Promise<void>;

async function runReviewGit(args: string[], options: ReviewGitCommandOptions): Promise<void> {
  await execFileAsync('git', args, options);
}

function reviewGitOptions(cwd: string, env: NodeJS.ProcessEnv): ReviewGitCommandOptions {
  return {
    cwd,
    timeout: REVIEW_PUSH_TIMEOUT_MS,
    killSignal: 'SIGKILL',
    env: {
      ...env,
      GIT_TERMINAL_PROMPT: '0',
      GIT_ASKPASS: 'true',
      SSH_ASKPASS: 'true',
    },
  };
}

/** PAN-8090: no review of commits that hold text of a private ticket, because the push would publish them. */
async function assertNoTicketText(issueId: string, root: WorkspaceRepoRoot, env: NodeJS.ProcessEnv): Promise<void> {
  const refusal = await ticketTextRefusal(issueId, root.dir, env, `refs/heads/${root.sourceBranch}`);
  if (refusal) throw new Error(refusal);
}

export async function pushLocalReviewBranches(
  issueId: string,
  workspacePath: string,
  dependencies: {
    resolveRoots?: (issueId: string, workspacePath: string) => WorkspaceRepoRoot[];
    runGit?: ReviewGitRunner;
    /** PAN-6944: the trusted git environment of a member root (default `workspaceRootGitEnv`). */
    memberGitEnv?: (issueId: string, root: WorkspaceRepoRoot) => Promise<NodeJS.ProcessEnv>;
  } = {},
): Promise<void> {
  // PAN-7128: only the operator pushes an operator-push issue's branch; review reads what they pushed.
  if (issuePushPolicy(issueId) === 'operator') return;
  const roots = (dependencies.resolveRoots ?? resolveWorkspaceRepoRoots)(issueId, workspacePath);
  const runGit = dependencies.runGit ?? runReviewGit;
  for (const root of roots) {
    // Outside the try: a refused workspace must fail the push, not read as a missing branch.
    // PAN-6944: a member runs through its registered checkout's git dir, and its branch is always
    // pushed: a member without its feature branch fails the push instead of being skipped.
    if (rootLayout(root) === 'members') {
      // PAN-6983: an adopted PR's branch is never pushed; its forge head is what the review reads.
      if (isAdoptedMember(issueId, root.repoKey)) continue;
      const env = await (dependencies.memberGitEnv ?? workspaceRootGitEnv)(issueId, root);
      await assertNoTicketText(issueId, root, env);
      await runGit(['push', 'origin', root.sourceBranch], reviewGitOptions(root.dir, env));
      continue;
    }
    const options = reviewGitOptions(root.dir, await hostGitEnv(root.dir) ?? process.env);
    try {
      await runGit(
        ['rev-parse', '--verify', '--quiet', `refs/heads/${root.sourceBranch}`],
        options,
      );
    } catch {
      continue;
    }
    await assertNoTicketText(issueId, root, options.env);
    await runGit(['push', 'origin', root.sourceBranch], options);
  }
}
