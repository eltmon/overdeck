/** What a new worktree of a private ticket needs (PAN-8090). Every place that makes one calls this right after it. */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { markTicketsWorkspace, splitProjectOf } from '../projects/issues-repo.js';

/**
 * Marks the workspace and hides `.pan/` and `.overdeck/` from git in it and in its `repos`, because `pan sync-main`
 * commits every file that git does not ignore. Does nothing for a ticket that lives with its code.
 */
export async function prepareTicketsWorkspace(issueId: string, workspacePath: string, repos: readonly string[] = []): Promise<void> {
  if (!markTicketsWorkspace(workspacePath, issueId)) return;
  const { hidePlanFiles } = await import('../overdeck/local-plan-prepare.js');
  const checkedOut = (dir: string): boolean => existsSync(join(dir, '.git'));
  // The wrapper of several repositories is a plain repository of its own, not a worktree.
  await hidePlanFiles([workspacePath].filter(checkedOut), { unsharedCommon: true });
  await hidePlanFiles(repos.filter(checkedOut));
}

/** Hides plan files in a repository that joins the workspace of a private ticket later. The workspace keeps the mark it has, or has none. */
export async function hideMemberPlanFiles(issueId: string, repo: string): Promise<void> {
  if (!splitProjectOf(issueId)) return;
  const { hidePlanFiles } = await import('../overdeck/local-plan-prepare.js');
  await hidePlanFiles([repo]);
}
