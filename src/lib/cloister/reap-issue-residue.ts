import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { exec } from 'node:child_process';
import { promisify } from 'node:util';
import { Effect } from 'effect';

import { deleteLocalBranch } from '../git/branch-delete.js';
import { verifyBranchMergedImpl, type VerifyBranchMergedOptions } from '../lifecycle/verify-merged.js';
import { AGENTS_DIR } from '../paths.js';
import { killSession, listSessionNames } from '../tmux.js';
import { teardownWorkspaceDockerByName } from '../workspace-manager/docker.js';
import { removeWorkspaceDirectory } from '../workspace-manager/remove-directory.js';
import { pruneAgentStateDir } from '../agents/state-dir-removal.js';
import { reapWorkerWorktrees } from '../workspaces/worker-worktrees.js';
import { retireIssueWorkspaceRow } from '../workspaces/retire-issue-row.js';
import { keepFolderRecords } from '../workspaces/kept-records.js';
import { reportKeptWorkspace, workLostByRemoval } from '../workspaces/removal-guard.js';
import type { IssueMemberRoot } from '../workspaces/closed-issue-workspaces.js';
import { isAdoptedBranch } from '../workspace-manager/issue-members.js';
import { operatorPushRefusal } from '../projects/push-policy.js';
import { loadCloisterConfigSync } from './config.js';
import { confirmClosedForRemoval } from './issue-closed.js';
import type { IssueDockerResidue } from './closed-issue-residue.js';

const execAsync = promisify(exec);

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export interface ReapIssueResidueOptions {
  /**
   * PAN-6066: the patrol's per-pass Docker snapshot for this issue. `undefined`
   * (the reactive close path) or `null` (Docker unreadable) tears down
   * unconditionally, as before.
   */
  dockerResidue?: IssueDockerResidue | null;
  /** PAN-6066: return no lines when the call did nothing (patrol path only). */
  silentWhenNothingDone?: boolean;
  /** PAN-7527: the merged pull request, when the close-out of the issue has just read it. */
  readPullRequest?: VerifyBranchMergedOptions['readPullRequest'];
}

export async function reapIssueResidue(
  projectPath: string,
  issueId: string,
  options: ReapIssueResidueOptions = {},
): Promise<string[]> {
  const actions: string[] = [];
  const issueLower = issueId.toLowerCase();
  const branchName = `feature/${issueLower}`;
  let didWork = false;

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
        didWork = true;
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
      didWork = true;
    }
  } catch {
    // Backend unavailable — nothing more to close.
  }

  const workspacePath = join(projectPath, 'workspaces', `feature-${issueLower}`);

  // Destructive cleanup needs positive proof that the work merged: a closed
  // but unmerged branch may hold work worth recovering, including the
  // database in the stack's named volumes (PAN-5959). The close-out's own
  // verifier asks the forge first, then checks every member repo of a
  // polyrepo project. A merged PR alone is not proof: the branch may carry
  // code pushed after it, so the feature branch tips must be covered by the
  // merge (`requireBranchCovered`). A skipped result ("issue already closed")
  // or an absent branch is no proof either: an `ls-remote` that fails reads as
  // absent too, and a polyrepo root never holds the branch. Volumes go only
  // with the folder.
  let mergeProof: string;
  let reapDisk: boolean;
  let spanning = false;
  try {
    const verdict = await verifyBranchMergedImpl({ issueId: issueId.toUpperCase(), projectPath }, { requireBranchCovered: true, ...(options.readPullRequest ? { readPullRequest: options.readPullRequest } : {}) });
    reapDisk = verdict.success && !verdict.skipped;
    spanning = verdict.spanning === true;
    mergeProof = verdict.success
      ? (verdict.skipped ? 'merge check skipped' : 'merged')
      : verdict.error ?? 'merge not verified';
  } catch (err) {
    reapDisk = false;
    mergeProof = `merge check failed: ${err instanceof Error ? err.message : String(err)}`;
  }

  // A merged branch proves nothing about the working trees: the folder (and
  // every `.swarm/worker-<n>` worktree in it) is force-removed below, so any
  // uncommitted work keeps the folder, the branches and the volumes (PAN-5979).
  // So do commits the merged branch does not hold, a rebase or merge in
  // progress, precious gitignored files (`.env*`, dumps, `.tmp/`) and files in
  // the synced `.claude/` folders that pan sync did not write (PAN-5990).
  // Decided before the teardown, which wipes volumes exactly when reapDisk.
  // PAN-6944: a spanning issue also needs every member's own merge proof, clean
  // member worktrees and no commit outside each merged PR, or every worktree stays.
  let dirtyReason: string | null = null;
  let mayBeOpen = false;
  let members: IssueMemberRoot[] = [];
  if (reapDisk) {
    dirtyReason = await workLostByRemoval(workspacePath, issueId.toUpperCase(), 'merged');
    if (!dirtyReason && spanning) {
      const { checkSpanningTeardown } = await import('../workspace-manager/member-teardown.js');
      const gate = await checkSpanningTeardown(issueId.toUpperCase(), workspacePath);
      if (gate.kind === 'refused') dirtyReason = gate.reason;
      else if (gate.kind === 'ready') members = gate.members;
    }
    if (dirtyReason) {
      reapDisk = false;
      if (existsSync(workspacePath)) await reportKeptWorkspace(issueId, workspacePath, dirtyReason);
    } else {
      // PAN-7304: last, because the callers may go by a cached answer or by Overdeck's own notes.
      const notClosed = await confirmClosedForRemoval(issueId.toUpperCase());
      if (notClosed) {
        dirtyReason = notClosed;
        reapDisk = false;
        mayBeOpen = true;
      }
    }
  }

  // Stop the Docker stack by name whatever the merged check says, and whether
  // or not the workspace dir still exists: leaked containers and `_devnet`
  // networks eventually exhaust Docker's address pools. Only a reapable issue
  // also loses its named volumes; an unmerged one keeps them for recovery.
  // PAN-6066: in the patrol path, the per-pass Docker snapshot says whether
  // there is anything to tear down; `undefined`/`null` (reactive close path,
  // or Docker unreadable) tears down unconditionally as before.
  const docker = options.dockerResidue;
  // PAN-7527: opened again a moment ago, or nobody knows: then its stack goes on running.
  const runTeardown = !mayBeOpen && (!docker || docker.stack || (docker.volumes && reapDisk));
  if (runTeardown) {
    didWork = true;
    try {
      const teardownResult = await teardownWorkspaceDockerByName(issueLower, { wipeVolumes: reapDisk && 'caches' });
      if (teardownResult.networkRemoved) {
        actions.push(`removed Docker stack for feature-${issueLower}${reapDisk ? '' : ' (volumes kept)'}`);
      } else {
        actions.push(`Docker network for feature-${issueLower} still present`);
      }
    } catch (err) {
      actions.push(`Docker teardown failed for ${issueId}: ${(err as Error).message}`);
    }
  }

  if (!reapDisk) {
    // PAN-7130: archive the row even when the merge is not proven — the
    // folder being gone is the only fact that matters here.
    const retiredName = await retireIssueWorkspaceRow(issueId);
    if (retiredName) {
      actions.push(`archived workspace row ${retiredName}`);
      didWork = true;
    }
    // PAN-6066: a patrol-path call that did nothing (no session killed, no
    // pane closed, no teardown run) reports nothing — repeating the "merge
    // not proven" verdict after every restart is noise; the reactive close
    // path still reports it once, at close time.
    if (options.silentWhenNothingDone && !didWork) return actions;
    actions.push(dirtyReason
      ? `skipped disk reap for ${issueId} — work kept (${dirtyReason})`
      : `skipped disk reap for ${issueId} — merge not proven (${mergeProof})`);
    return actions;
  }

  // PAN-5218: the journal dies with the workspace; file any advisory follow-up still pending first.
  try {
    const { flushAdvisoryFollowupsBeforeReap } = await import('./advisory-followup-patrol.js');
    await flushAdvisoryFollowupsBeforeReap(issueId, workspacePath);
  } catch {
    // Never holds the reap.
  }

  // PAN-7991: the issue page still shows the times and the review afterwards.
  try {
    await keepFolderRecords(issueId, workspacePath);
  } catch (err) {
    const reason = `its records could not be copied: ${err instanceof Error ? err.message : String(err)}`;
    await reportKeptWorkspace(issueId, workspacePath, reason);
    actions.push(`kept workspace ${workspacePath} — ${reason}`);
    return actions;
  }

  // PAN-6944: member worktrees go first, each through its own clone; the home goes last.
  if (members.length > 0) {
    const { removeMemberWorktrees } = await import('../workspace-manager/member-teardown.js');
    const removal = await removeMemberWorktrees(members);
    actions.push(...removal.actions);
    if (removal.failure) {
      actions.push(`kept workspace ${workspacePath} — ${removal.failure}`);
      return actions;
    }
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
        // Git still lists the removed folder as a worktree, which makes the
        // `git branch -D` below refuse with "used by worktree".
        await execAsync('git worktree prune', { cwd: projectPath, timeout: 30_000 }).catch(() => {});
      } catch (err) {
        actions.push(`failed to remove workspace ${workspacePath}: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  // PAN-5233/PAN-7130: retire the registry row once its directory is gone,
  // whoever removed it. Without this every reaped issue left a live
  // `kind='issue'` row pointing at a deleted path. Archive, never delete —
  // the row owns the issue's memory home.
  const archivedName = await retireIssueWorkspaceRow(issueId);
  if (archivedName) actions.push(`archived workspace row ${archivedName}`);

  // PAN-6983: an adopted PR's branch belongs to its author; it is kept, locally and on origin.
  if (isAdoptedBranch(issueId, branchName)) {
    actions.push(`kept adopted branch ${branchName}`);
  } else if (loadCloisterConfigSync().close_out?.delete_feature_branch) {
    // PAN-7991: without that setting the branch stays, so that the folder can be made again from it.
    // PAN-6734: deleteLocalBranch, since `git branch -D` replaces the shared config file.
    try {
      if ((await deleteLocalBranch(projectPath, branchName, { force: true })) === 'deleted') {
        actions.push(`deleted local branch ${branchName}`);
      }
    } catch {
      // Git unavailable; nothing to report.
    }

    // PAN-7128: the operator owns an operator-push issue's remote branch, as an author owns an adopted one.
    if (operatorPushRefusal(issueId.toUpperCase())) {
      actions.push(`kept remote branch ${branchName} (push_policy is operator)`);
    } else {
      try {
        await execAsync(`git push origin --delete "${branchName}"`, { cwd: projectPath });
        actions.push(`deleted remote branch ${branchName}`);
      } catch {
        // Branch may not exist remotely.
      }
    }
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
