import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { Effect } from 'effect';

import { isBranchMerged } from '../close-out.js';
import { AGENTS_DIR } from '../paths.js';
import { killSession, listSessionNames } from '../tmux.js';
import { teardownWorkspaceDockerByName } from '../workspace-manager/docker.js';
import { removeWorkspaceDirectory } from '../workspace-manager/remove-directory.js';
import { pruneAgentStateDir } from '../agents/state-dir-removal.js';
import { reapWorkerWorktrees } from '../workspaces/worker-worktrees.js';
import { getWorkspaceForIssue } from '../workspaces/resolver.js';
import { archiveWorkspace } from '../workspaces/writer.js';

const execAsync = promisify(exec);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export async function reapIssueResidue(projectPath: string, issueId: string): Promise<string[]> {
  const actions: string[] = [];
  const issueLower = issueId.toLowerCase();
  const branchName = `feature/${issueLower}`;

  try {
    const sessions = await Effect.runPromise(listSessionNames());
    const exactSessions = new Set([
      `agent-${issueLower}`,
      `test-${issueLower}`,
      `merge-${issueLower}`,
    ]);
    const reviewRegex = new RegExp(`^review-${escapeRegex(issueLower)}-\\d+`);
    for (const session of sessions) {
      if (!exactSessions.has(session) && !reviewRegex.test(session)) continue;
      try {
        await Effect.runPromise(killSession(session));
        actions.push(`killed tmux session ${session}`);
      } catch {
        // Session may already be gone.
      }
    }
  } catch {
    // tmux server may not be running.
  }

  // PAN-3947: on a Herdr host the issue's agents live in panes stamped with its
  // `issue` token, not in named tmux sessions. No-op on a tmux host.
  try {
    const { closeIssuePanes } = await import('../terminal-backends/launch.js');
    for (const agentName of await closeIssuePanes(issueId)) {
      actions.push(`closed Herdr pane ${agentName}`);
    }
  } catch {
    // Backend unavailable — nothing more to close.
  }

  // Destructive cleanup is gated on the merged check: a closed but genuinely
  // unmerged branch may hold work worth recovering, including the database in
  // the stack's named volumes (PAN-5959). Volumes go exactly when the
  // workspace folder goes.
  let merged: Awaited<ReturnType<typeof isBranchMerged>> | null = null;
  let mergedCheckError: unknown = null;
  try {
    merged = await isBranchMerged(branchName, projectPath);
  } catch (err) {
    mergedCheckError = err;
  }
  const reapDisk = merged !== null && merged.status !== 'unmerged';

  // Stop the Docker stack by name whatever the merged check says, and whether
  // or not the workspace dir still exists: leaked containers and `_devnet`
  // networks eventually exhaust Docker's address pools. Only a reapable issue
  // also loses its named volumes; an unmerged one keeps them for recovery.
  try {
    const teardownResult = await teardownWorkspaceDockerByName(issueLower, { wipeVolumes: reapDisk });
    if (teardownResult.networkRemoved) {
      actions.push(`removed Docker stack for feature-${issueLower}${reapDisk ? '' : ' (volumes kept)'}`);
    } else {
      actions.push(`Docker network for feature-${issueLower} still present`);
    }
  } catch (err) {
    actions.push(`Docker teardown failed for ${issueId}: ${(err as Error).message}`);
  }

  if (mergedCheckError !== null) throw mergedCheckError;
  if (!reapDisk) {
    actions.push(`skipped disk reap for ${issueId} — branch unmerged`);
    return actions;
  }

  const workspacePath = join(projectPath, 'workspaces', `feature-${issueLower}`);
  // PAN-5218: the journal dies with the workspace; file any advisory follow-up still pending first.
  try {
    const { flushAdvisoryFollowupsBeforeReap } = await import('./advisory-followup-patrol.js');
    await flushAdvisoryFollowupsBeforeReap(issueId, workspacePath);
  } catch {
    // Never holds the reap.
  }

  // PAN-3920: registered workers' `.swarm/worker-<n>` worktrees and their
  // `<feature>-worker-<n>` branches go with the issue.
  try {
    actions.push(...await reapWorkerWorktrees(projectPath, issueId, { removeWorktrees: true }));
  } catch {
    // Git unavailable — the workspace removal below still runs.
  }

  if (existsSync(workspacePath)) {
    try {
      await execAsync(`git worktree remove "${workspacePath}" --force`, { cwd: projectPath });
      actions.push(`removed workspace ${workspacePath}`);
    } catch {
      // Root-owned files the containers wrote make a plain removal fail
      // partway; the removal door retries them through Docker (PAN-5959).
      try {
        await removeWorkspaceDirectory(workspacePath);
        actions.push(`removed workspace ${workspacePath}`);
      } catch (err) {
        actions.push(`failed to remove workspace ${workspacePath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // PAN-5233: retire the registry row once its directory is gone, whoever
  // removed it. Without this every reaped issue left a live `kind='issue'` row
  // pointing at a deleted path. Archive, never delete — the row owns the
  // issue's memory home.
  if (!existsSync(workspacePath)) {
    try {
      const row = getWorkspaceForIssue(issueId.toUpperCase());
      if (row) {
        await archiveWorkspace(row.id);
        actions.push(`archived workspace row ${row.name}`);
      }
    } catch {
      // Registry unavailable — the disk reap above already succeeded.
    }
  }

  try {
    await execAsync(`git branch -D "${branchName}"`, { cwd: projectPath });
    actions.push(`deleted local branch ${branchName}`);
  } catch {
    // Branch may not exist locally.
  }

  try {
    await execAsync(`git push origin --delete "${branchName}"`, { cwd: projectPath });
    actions.push(`deleted remote branch ${branchName}`);
  } catch {
    // Branch may not exist remotely.
  }

  for (const agentDirName of [`agent-${issueLower}`, `planning-${issueLower}`]) {
    const agentDir = join(AGENTS_DIR, agentDirName);
    if (!existsSync(agentDir)) continue;
    try {
      const result = await pruneAgentStateDir(agentDir);
      actions.push(`pruned agent state ${agentDirName} (${result.removed.length} regenerable entr${result.removed.length === 1 ? 'y' : 'ies'} removed)`);
    } catch {
      // Already gone or inaccessible.
    }
  }

  return actions;
}
