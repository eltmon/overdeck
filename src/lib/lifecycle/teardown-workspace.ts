/**
 * teardown-workspace — Full workspace cleanup.
 *
 * Consolidates workspace teardown from close-out.ts and workspace-manager.ts.
 * Handles: tmux sessions, Docker containers, git worktrees,
 * agent state directories, and (optionally) git branches.
 *
 * The workspace-manager's removeWorkspace() handles additional project-specific
 * cleanup (DNS, tunnels, Hume, ports) that this module does not cover.
 * In Phase 2, removeWorkspace() will delegate to this module for the common steps.
 */

import { existsSync } from 'fs';
import { readFile, rm } from 'fs/promises';
import { join, basename, dirname } from 'path';
import { homedir } from 'os';
import { exec, execFile } from 'child_process';
import { promisify } from 'util';
import { Effect } from 'effect';
import { AGENTS_DIR } from '../paths.js';
import { pidsWithCwdUnder } from '../process-cwd.js';
import { killSession, sessionExists, listSessionNames } from '../tmux.js';
import type { LifecycleContext, StepResult, TeardownOptions } from './types.js';
import { stepOk, stepSkipped, stepFailed } from './types.js';
import { findAllWorkspacePaths, findWorkspacePath } from './archive-planning.js';
import { getContainersReferencingWorkspacePath } from '../workspace-manager.js';
import { DEVCONTAINER_DIRNAME } from '../workspace/devcontainer-renderer.js';
import { pruneAgentStateDir } from '../agents/state-dir-removal.js';
import { deleteLocalBranch } from '../git/branch-delete.js';
import { isAdoptedBranch } from '../workspace-manager/issue-members.js';
import { operatorPushRefusal } from '../projects/push-policy.js';
import { keepFolderRecords } from '../workspaces/kept-records.js';
import { commitsLostByBranchRemoval, reportKeptWorkspace, workLostByRemoval } from '../workspaces/removal-guard.js';
import { reapWorkerWorktrees } from '../workspaces/worker-worktrees.js';
import { listAgentStatesSync, saveAgentStateSync } from '../agents/agent-state.js';
import { revokeAgentMcpTokensForIssue } from '../mcp/agent-token.js';
import { toFeatureIdent } from '../workspace-config.js';
import type { IssueMemberRoot } from '../workspaces/closed-issue-workspaces.js';
import type { StopWorkspaceDockerOptions } from '../workspace-manager/docker.js';
import type { DockerCleanupResult } from '../workspace-manager/types.js';
import { retireIssueWorkspaceRow } from '../workspaces/retire-issue-row.js';
import { localLanding } from '../overdeck/derived-local-review.js';

const execAsync = promisify(exec);
// PAN-5702 (F-15): branch names (some read from `git ls-remote origin`) go to git as argv, never through a shell.
const execFileAsync = promisify(execFile);

/**
 * Kill tmux sessions associated with an issue.
 */
function killTmuxSessions(issueLower: string): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: () => killTmuxSessionsImpl(issueLower),
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepFailed('teardown:tmux-sessions', `Failed: ${(err as Error).message}`)),
    ),
  );
}

export function persistIssueAgentsStopped(issueLower: string): number {
  let persisted = 0;
  for (const state of listAgentStatesSync()) {
    if ((state.issueId ?? '').toLowerCase() !== issueLower) continue;
    if (state.status === 'stopped') continue;
    state.status = 'stopped';
    state.stoppedAt = new Date().toISOString();
    saveAgentStateSync(state);
    persisted++;
  }
  return persisted;
}

/**
 * Persist the issue's agents stopped, then revoke their MCP tokens (PAN-4927
 * D-12). Close-out writes `stopped` without `stopAgent`, so it revokes here,
 * while the agent states still name their issue. Never throws on the revoke.
 */
export async function persistIssueAgentsStoppedAndRevoke(issueLower: string): Promise<number> {
  const persisted = persistIssueAgentsStopped(issueLower);
  await revokeAgentMcpTokensForIssue(issueLower);
  return persisted;
}

async function killTmuxSessionsImpl(issueLower: string): Promise<StepResult> {
  const step = 'teardown:tmux-sessions';
  let killed = 0;

  // Exact-match sessions (agent, test, merge, planning, strike).
  const exactPatterns = [
    `agent-${issueLower}`,
    `test-${issueLower}`,
    `merge-${issueLower}`,
    `planning-${issueLower}`,
    `strike-${issueLower}`,
  ];
  // Not an agent check (PAN-5652): this step sweeps tmux sessions by name; the kill is tmux-only.
  for (const session of exactPatterns) {
    if (await Effect.runPromise(sessionExists(session))) {
      try {
        await Effect.runPromise(killSession(session));
        killed++;
      } catch {
        // session may have died between check and kill
      }
    }
  }

  // Pattern-match sessions for review coordinators, review specialists, and
  // canonical specialists. Today's naming uses the UPPER issue ID (PAN-1024)
  // not the lower form, and includes session families that the prior
  // single-regex didn't cover. PAN-1024 close-out left
  // `review-coordinator-PAN-1024-...` and
  // `specialist-overdeck-PAN-1024-test-agent` alive (2026-05-09).
  //
  // Patterns we now match (case-insensitive on the issue ID):
  //   - review-coordinator-<ISSUE>-<timestamp>
  //   - review-<ISSUE>-<timestamp>-<role>          (legacy)
  //   - specialist-<projectKey>-<ISSUE>-<role>     (canonical PAN-830/915)
  try {
    const allSessions = await Effect.runPromise(listSessionNames());
    const escapedLower = issueLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const escapedUpper = issueLower.toUpperCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const issuePart = `(${escapedLower}|${escapedUpper})`;
    const patterns: RegExp[] = [
      new RegExp(`^review-coordinator-${issuePart}-\\d+`),
      new RegExp(`^review-${issuePart}-\\d+`),
      new RegExp(`^specialist-[^-]+(?:-[^-]+)*?-${issuePart}-`),
    ];
    const matchedSessions = allSessions.filter(s => patterns.some(p => p.test(s)));
    for (const session of matchedSessions) {
      try {
        await Effect.runPromise(killSession(session));
        killed++;
      } catch {
        // session may have died between check and kill
      }
    }
  } catch {
    // Session listing may fail if tmux server is not running
  }

  // PAN-3947: on a Herdr host none of the names above exist — every agent of
  // the issue lives in a pane stamped with its `issue` token. Close them all
  // through the terminal backend. No-op on a tmux host.
  let closedPanes = 0;
  try {
    const { closeIssuePanes } = await import('../terminal-backends/launch.js');
    closedPanes = (await closeIssuePanes(issueLower)).length;
  } catch {
    // Backend unavailable — nothing more this step can close.
  }

  // The state directory is durable after close-out. Persist the terminal
  // lifecycle fact before pruning so a closed Session tab never projects a
  // retained agent as writable/live after the terminal has been killed.
  await persistIssueAgentsStoppedAndRevoke(issueLower);

  // NOTE: Per-project ephemeral specialists (specialist-{project}-{type}) are NOT killed here.
  // They belong to the project, not the issue, and accumulate context across issues via --resume.
  // Their grace period / idle timeout handles cleanup when no new work arrives.

  if (killed > 0 || closedPanes > 0) {
    const details: string[] = [];
    if (killed > 0) details.push(`Killed ${killed} tmux session(s)`);
    if (closedPanes > 0) details.push(`Closed ${closedPanes} Herdr pane(s)`);
    return stepOk(step, details);
  }
  return stepSkipped(step, ['No tmux sessions or Herdr panes found']);
}

/** PAN-7308: what `pan close` says about a database that outlives the workspace. */
async function keptVolumeLines({ keptVolumes: kept, volumesUnread }: Pick<DockerCleanupResult, 'keptVolumes' | 'volumesUnread'>): Promise<string[]> {
  if (volumesUnread) return [volumesUnread];
  return kept?.length ? (await import('../workspace-manager/kept-volumes.js')).describeKeptVolumes(kept) : [];
}

type VolumeFate = Pick<StopWorkspaceDockerOptions, 'wipeVolumes' | 'closeOut'>;

/**
 * Stop Docker containers for the workspace.
 */
function stopDocker(
  workspacePath: string,
  issueLower: string,
  volumes: VolumeFate,
): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: () => stopDockerImpl(workspacePath, issueLower, volumes),
    catch: (err) => err,
  }).pipe(
    Effect.catch(() =>
      Effect.succeed(stepSkipped('teardown:docker', ['Docker cleanup skipped (not running or failed)'])),
    ),
  );
}

async function stopDockerImpl(
  workspacePath: string,
  issueLower: string,
  volumes: VolumeFate,
): Promise<StepResult> {
  const step = 'teardown:docker';
  try {
    const { stopWorkspaceDocker } = await import('../workspace-manager.js');
    // Only reached when the workspace is being deleted.
    const result = await stopWorkspaceDocker(workspacePath, issueLower, volumes);
    return stepOk(step, ['Stopped Docker containers', ...await keptVolumeLines(result)]);
  } catch {
    return stepSkipped(step, ['Docker cleanup skipped (not running or failed)']);
  }
}

/**
 * Tear down an issue's Docker stack and networks by compose project name when
 * the workspace directory no longer exists (PAN-3900).
 */
function teardownDockerByName(issueLower: string, volumes: VolumeFate): Effect.Effect<StepResult> {
  return Effect.promise(async () => {
    try {
      const { teardownWorkspaceDockerByName } = await import('../workspace-manager/docker.js');
      // Only reached when the workspace is being deleted.
      const result = await teardownWorkspaceDockerByName(issueLower, volumes);
      return stepOk('teardown:docker', [...result.steps, ...await keptVolumeLines({ keptVolumes: result.keptVolumes })]);
    } catch {
      return stepSkipped('teardown:docker', ['Docker teardown by name skipped (not running or failed)']);
    }
  });
}

/**
 * Detect whether a PID belongs to a process running inside a Docker container.
 * Container processes appear in host lsof output when paths are bind-mounted.
 */
async function isDockerContainerProcess(pid: string): Promise<boolean> {
  try {
    const cgroup = await readFile(`/proc/${pid}/cgroup`, 'utf-8');
    return cgroup.includes('/docker-') || cgroup.includes('/docker/');
  } catch {
    return false;
  }
}

/**
 * Kill orphaned host processes for a workspace.
 */
function killOrphanedProcesses(workspacePath: string): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: () => killOrphanedProcessesImpl(workspacePath),
    catch: (err) => err,
  }).pipe(
    Effect.catch(() =>
      Effect.succeed(stepSkipped('teardown:orphaned-processes', ['Orphaned process cleanup failed (non-fatal)'])),
    ),
  );
}

async function killOrphanedProcessesImpl(workspacePath: string): Promise<StepResult> {
  const step = 'teardown:orphaned-processes';
  try {
    // Find PIDs with cwd inside the workspace. NEVER select by open files
    // (`lsof +D`): Bun's hardlinked node_modules make the dashboard and every
    // conversation's PTY supervisor appear to hold files "in" any workspace
    // via mmap'd native addons — see src/lib/process-cwd.ts.
    const pids = await pidsWithCwdUnder(workspacePath);

    if (pids.length === 0) {
      return stepSkipped(step, ['No orphaned processes found']);
    }

    // Don't kill our own process or the dashboard
    const myPid = String(process.pid);
    const safePids = pids.filter(p => p !== myPid);

    if (safePids.length === 0) {
      return stepSkipped(step, ['No orphaned processes to kill']);
    }

    // Filter out Docker container processes — they appear in host lsof due to bind mounts
    const hostPids: string[] = [];
    for (const pid of safePids) {
      if (!(await isDockerContainerProcess(pid))) {
        hostPids.push(pid);
      }
    }

    if (hostPids.length === 0) {
      return stepSkipped(step, ['No orphaned host processes to kill (all were container processes)']);
    }

    await execAsync(`kill ${hostPids.join(' ')} 2>/dev/null || true`, { encoding: 'utf-8', timeout: 5000 });
    return stepOk(step, [`Killed ${hostPids.length} orphaned process(es)`]);
  } catch {
    return stepSkipped(step, ['Orphaned process cleanup failed (non-fatal)']);
  }
}

/**
 * Remove git worktree for the workspace.
 */
function removeWorktree(
  projectPath: string,
  workspacePath: string,
): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: () => removeWorktreeImpl(projectPath, workspacePath),
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepFailed('teardown:worktree', `Failed to remove workspace: ${(err as Error).message}`)),
    ),
  );
}

async function removeWorktreeImpl(
  projectPath: string,
  workspacePath: string,
): Promise<StepResult> {
  const step = 'teardown:worktree';
  if (!existsSync(workspacePath)) {
    return stepSkipped(step, ['Workspace directory does not exist']);
  }

  // Guard: never delete workspace (and its `.devcontainer/`) while containers
  // still reference compose paths inside it.
  const orphanedContainers = await getContainersReferencingWorkspacePath(workspacePath);
  if (orphanedContainers.length > 0) {
    return stepFailed(
      step,
      `Cannot remove workspace: ${orphanedContainers.length} Docker container(s) still reference compose paths in ${DEVCONTAINER_DIRNAME}/. ` +
        `Run workspace Docker cleanup first or stop the containers manually.`,
    );
  }

  try {
    await execAsync(`git worktree remove "${workspacePath}" --force`, { cwd: projectPath });
    return stepOk(step, ['Removed git worktree']);
  } catch {
    // worktree remove failed — try direct removal
    try {
      await rm(workspacePath, { recursive: true, force: true });
      return stepOk(step, ['Removed workspace directory after worktree removal failed']);
    } catch (err) {
      return stepFailed(step, `Failed to remove workspace: ${(err as Error).message}`);
    }
  }
}

/**
 * Registered workers' residue (PAN-3920). Their `.swarm/worker-<n>` worktrees
 * are removed only when the workspace itself is deleted: a kept workspace keeps
 * them, uncommitted changes included. Worker branches are deleted only when
 * already contained in the default or feature branch (`reapWorkerWorktrees`).
 */
export function removeWorkerWorktrees(projectPath: string, issueId: string, deletingWorkspace: boolean): Effect.Effect<StepResult> {
  const step = 'teardown:worker-worktrees';
  // The promise never rejects: a cleanup failure is reported as a skipped step.
  return Effect.promise(() =>
    reapWorkerWorktrees(projectPath, issueId, { removeWorktrees: deletingWorkspace }).then(
      (details) => (details.length > 0 ? stepOk(step, details) : stepSkipped(step, ['No worker worktrees'])),
      (err: unknown) => stepSkipped(step, [`Worker worktree cleanup failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`]),
    ));
}

/**
 * Remove every agent state directory tied to an issue.
 */
function removeAgentState(issueLower: string): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: () => removeAgentStateImpl(issueLower),
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepFailed('teardown:agent-state', `Failed: ${(err as Error).message}`)),
    ),
  );
}

async function removeAgentStateImpl(issueLower: string): Promise<StepResult> {
  const step = 'teardown:agent-state';
  const { readdir } = await import('fs/promises');

  let entries: string[];
  try {
    entries = await readdir(AGENTS_DIR);
  } catch {
    return stepSkipped(step, ['Agents directory not present']);
  }

  const work = `agent-${issueLower}`;
  const planner = `planning-${issueLower}`;
  const strike = `strike-${issueLower}`;
  const specialistPrefix = `agent-${issueLower}-`;
  const targets = entries.filter(name =>
    name === work || name === planner || name === strike || name.startsWith(specialistPrefix),
  );

  let pruned = 0;
  for (const name of targets) {
    try {
      await pruneAgentStateDir(join(AGENTS_DIR, name));
      pruned++;
    } catch { /* non-fatal */ }
  }

  if (pruned > 0) {
    return stepOk(step, [
      `Pruned ${pruned} agent directories (transcripts and state kept)`,
    ]);
  }
  return stepSkipped(step, ['No agent state directories found']);
}

/**
 * Delete feature branches (local + remote).
 */
/**
 * PAN-5702: a slot branch name read from `git ls-remote origin` is untrusted text that ends up in
 * the close-out comment; show it as a Markdown code span (backticks in it become ').
 */
function codeSpan(name: string): string {
  return `\`${name.replace(/`/g, "'")}\``;
}

export function deleteBranches(
  projectPath: string,
  issueLower: string,
): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: () => deleteBranchesImpl(projectPath, issueLower),
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepFailed('teardown:branches', `Failed: ${(err as Error).message}`)),
    ),
  );
}

async function deleteBranchesImpl(
  projectPath: string,
  issueLower: string,
): Promise<StepResult> {
  const step = 'teardown:branches';
  const branchName = `feature/${issueLower}`;
  const details: string[] = [];
  const localSlots = await execFileAsync('git', ['for-each-ref', '--format=%(refname:short)', `refs/heads/feature/${issueLower}-slot-*`], { cwd: projectPath, encoding: 'utf-8' })
    .then(({ stdout }) => stdout.trim().split('\n').filter(Boolean)).catch(() => [] as string[]);
  // PAN-8021: nothing of an issue that ends on this computer was pushed, so its remote is not asked.
  const endsHere = await localLanding(issueLower) !== null;
  const remoteSlots = endsHere ? [] : await execFileAsync('git', ['ls-remote', '--heads', 'origin', `feature/${issueLower}-slot-*`], { cwd: projectPath, encoding: 'utf-8' })
    .then(({ stdout }) => stdout.trim().split('\n').map(line => line.split('refs/heads/')[1]).filter((name): name is string => Boolean(name))).catch(() => [] as string[]);

  // Delete local branch (PAN-6734: deleteLocalBranch, since `git branch -D` replaces the shared config file)
  const deleted = (branch: string) => deleteLocalBranch(projectPath, branch, { force: true }).then((outcome) => outcome === 'deleted', () => false);
  // PAN-6983: an adopted PR's branch belongs to its author; Overdeck deletes it neither locally nor on origin.
  const adopted = isAdoptedBranch(issueLower, branchName);
  if (adopted) {
    details.push(`Kept adopted branch ${branchName}, locally and on origin`);
  } else if (await deleted(branchName)) {
    details.push(`Deleted local branch ${branchName}`);
  } else {
    details.push(`Local branch ${branchName} not found (already deleted)`);
  }

  for (const slotBranch of localSlots) {
    if (await deleted(slotBranch)) details.push(`Deleted local branch ${codeSpan(slotBranch)}`);
    else details.push(`Failed to delete local branch ${codeSpan(slotBranch)}`);
  }

  // Delete remote branch. PAN-7128: the operator owns an operator-push issue's remote branch.
  const operatorPush = !endsHere && operatorPushRefusal(issueLower.toUpperCase()) !== null;
  if (operatorPush && !adopted) details.push(`Kept remote branch ${branchName}: push_policy is operator`);
  if (!adopted && !operatorPush && !endsHere) {
    try {
      await execFileAsync('git', ['push', 'origin', '--delete', branchName], { cwd: projectPath, encoding: 'utf-8' });
      details.push(`Deleted remote branch ${branchName}`);
    } catch {
      details.push(`Remote branch ${branchName} not found (already deleted)`);
    }
  }

  for (const slotBranch of remoteSlots) {
    try {
      await execFileAsync('git', ['push', 'origin', '--delete', slotBranch], { cwd: projectPath, encoding: 'utf-8' });
      details.push(`Deleted remote branch ${codeSpan(slotBranch)}`);
    } catch { details.push(`Failed to delete remote branch ${codeSpan(slotBranch)}`); }
  }

  return stepOk(step, details);
}

/**
 * Whether a local branch exists and is fully merged into main.
 */
async function localBranchMergedState(
  projectPath: string,
  branchName: string,
): Promise<{ exists: boolean; merged: boolean }> {
  try {
    await execAsync(`git show-ref --verify --quiet "refs/heads/${branchName}"`, { cwd: projectPath, encoding: 'utf-8' });
  } catch {
    return { exists: false, merged: false };
  }
  try {
    await execAsync(`git merge-base --is-ancestor "${branchName}" main`, { cwd: projectPath, encoding: 'utf-8' });
    return { exists: true, merged: true };
  } catch {
    return { exists: true, merged: false };
  }
}

/**
 * Delete the strike branch (local + remote) once it is merged into main.
 *
 * Strike work (`pan strike`) lands on main directly, so a merged
 * `strike/<issue>` branch is pure residue — it is deleted on every teardown,
 * not just when `deleteBranches` is requested (PAN-1721). An UNMERGED strike
 * branch may hold the only copy of an aborted strike's work, so it is
 * preserved and reported instead.
 */
function deleteStrikeBranch(
  projectPath: string,
  issueLower: string,
): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: () => deleteStrikeBranchImpl(projectPath, issueLower),
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepFailed('teardown:strike-branch', `Failed: ${(err as Error).message}`)),
    ),
  );
}

async function deleteStrikeBranchImpl(
  projectPath: string,
  issueLower: string,
): Promise<StepResult> {
  const step = 'teardown:strike-branch';
  const branchName = `strike/${issueLower}`;
  const details: string[] = [];

  // Local branch
  const local = await localBranchMergedState(projectPath, branchName);
  if (local.exists) {
    if (local.merged) {
      try {
        // PAN-6734: deleteLocalBranch, since `git branch -D` replaces the shared config file.
        const outcome = await deleteLocalBranch(projectPath, branchName, { force: true });
        if (outcome !== 'deleted') throw new Error(`branch ${outcome}`);
        details.push(`Deleted local branch ${branchName}`);
      } catch (err) {
        details.push(`Failed to delete local branch ${branchName}: ${(err as Error).message}`);
      }
    } else {
      details.push(`Preserved local branch ${branchName} — not merged to main`);
    }
  }

  // Remote branch
  try {
    // PAN-8021: the remote of an issue that ends on this computer is not asked.
    const { stdout: remoteRef } = await localLanding(issueLower) !== null ? { stdout: '' } : await execAsync(
      `git ls-remote --heads origin "${branchName}" 2>/dev/null || true`,
      { cwd: projectPath, encoding: 'utf-8' },
    );
    if (remoteRef.trim()) {
      let remoteMerged = false;
      try {
        await execAsync(`git fetch origin "${branchName}"`, { cwd: projectPath, encoding: 'utf-8' });
        await execAsync('git merge-base --is-ancestor FETCH_HEAD main', { cwd: projectPath, encoding: 'utf-8' });
        remoteMerged = true;
      } catch {
        remoteMerged = false;
      }
      if (remoteMerged && operatorPushRefusal(issueLower.toUpperCase())) {
        details.push(`Kept remote branch ${branchName}: push_policy is operator`);
      } else if (remoteMerged) {
        await execAsync(`git push origin --delete "${branchName}"`, { cwd: projectPath, encoding: 'utf-8' });
        details.push(`Deleted remote branch ${branchName}`);
      } else {
        details.push(`Preserved remote branch ${branchName} — not merged to main`);
      }
    }
  } catch {
    // remote check/delete failed — non-fatal
  }

  if (details.length === 0) {
    return stepSkipped(step, [`No strike branch ${branchName} found`]);
  }
  return details.some(d => d.startsWith('Failed'))
    ? stepFailed(step, details.join('; '))
    : stepOk(step, details);
}

/**
 * Remove leftover strike worktrees (`workspaces/feature-<issue>-strike`).
 *
 * Runs when the regular worktree removal is gated off (remove_workspace=false
 * at close-out): a strike worktree has no post-close purpose once the strike
 * branch is merged or gone, and leaving it keeps the closed issue alive in
 * resource discovery (PAN-1721). Worktrees whose strike branch has unmerged
 * commits are preserved alongside the branch.
 */
function removeStrikeWorktrees(
  projectPath: string,
  issueLower: string,
  discardWork: boolean,
): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: () => removeStrikeWorktreesImpl(projectPath, issueLower, discardWork),
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepFailed('teardown:strike-worktree', `Failed: ${(err as Error).message}`)),
    ),
  );
}

async function removeStrikeWorktreesImpl(
  projectPath: string,
  issueLower: string,
  discardWork: boolean,
): Promise<StepResult> {
  const step = 'teardown:strike-worktree';
  const strikePaths = findAllWorkspacePaths(projectPath, issueLower).filter(p => p.endsWith('-strike'));
  if (strikePaths.length === 0) {
    return stepSkipped(step, ['No strike worktree found']);
  }

  const branch = await localBranchMergedState(projectPath, `strike/${issueLower}`);
  if (branch.exists && !branch.merged) {
    return stepSkipped(step, [`Preserved strike worktree — strike/${issueLower} not merged to main`]);
  }

  const details: string[] = [];
  for (const p of strikePaths) {
    const lost = discardWork ? null : await workLostByRemoval(p, issueLower.toUpperCase(), 'judged');
    if (lost) {
      details.push(`Kept ${p}: ${lost}`);
      continue;
    }
    const result = await removeWorktreeImpl(projectPath, p);
    details.push(...(result.details ?? [result.error ?? result.step]));
    if (!result.success && !result.skipped) {
      return stepFailed(step, `Failed to remove strike worktree ${p}: ${result.error ?? 'unknown error'}`);
    }
  }
  return stepOk(step, details);
}

/**
 * Clear shadow state for an issue.
 */
function clearShadowState(issueId: string): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: () => clearShadowStateImpl(issueId),
    catch: (err) => err,
  }).pipe(
    Effect.catch(() =>
      Effect.succeed(stepSkipped('teardown:shadow-state', ['Shadow state cleanup skipped (non-fatal)'])),
    ),
  );
}

async function clearShadowStateImpl(issueId: string): Promise<StepResult> {
  const step = 'teardown:shadow-state';
  try {
    const { removeShadowState } = await import('../shadow-state.js');
    const result = removeShadowState(issueId);
    if (result.success) {
      return stepOk(step, [`Cleared shadow state for ${issueId}`]);
    }
    return stepSkipped(step, ['No shadow state found']);
  } catch {
    return stepSkipped(step, ['Shadow state cleanup skipped (non-fatal)']);
  }
}

/**
 * Remove legacy .planning/<issue>/ directory from project root.
 */
function clearLegacyPlanningDir(
  projectPath: string,
  issueLower: string,
): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: async () => {
      const step = 'teardown:legacy-planning-dir';
      const legacyDir = join(projectPath, '.planning', issueLower);
      if (!existsSync(legacyDir)) {
        return stepSkipped(step, ['No legacy planning directory found']);
      }
      await rm(legacyDir, { recursive: true, force: true });
      return stepOk(step, [`Deleted legacy planning dir: ${legacyDir}`]);
    },
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepFailed('teardown:legacy-planning-dir', `Failed to delete legacy planning dir: ${(err as Error).message}`)),
    ),
  );
}

/**
 * Build template placeholders for project-specific cleanup (tunnel, Hume).
 */
function buildPlaceholders(
  ctx: LifecycleContext,
  opts: TeardownOptions,
  workspacePath: string,
) {
  const issueLower = ctx.issueId.toLowerCase();
  const featureFolder = `feature-${issueLower}`;
  const projName = opts.projectName || ctx.projectName || basename(ctx.projectPath);
  const domain = opts.workspaceConfig?.dns?.domain || 'localhost';
  return {
    FEATURE_NAME: issueLower,
    FEATURE_IDENT: toFeatureIdent(issueLower),
    FEATURE_FOLDER: featureFolder,
    BRANCH_NAME: `feature/${issueLower}`,
    COMPOSE_PROJECT: `${projName}-${featureFolder}`,
    DOMAIN: domain,
    PROJECT_NAME: projName,
    PROJECT_PATH: ctx.projectPath,
    WORKSPACE_PATH: workspacePath,
  };
}

/**
 * Remove Cloudflare tunnel ingress for workspace.
 */
function removeTunnelConfig(
  tunnelConfig: any,
  placeholders: Record<string, string>,
): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: async () => {
      const { removeTunnelIngress } = await import('../tunnel.js');
      const result = await removeTunnelIngress(tunnelConfig, placeholders as any);
      return stepOk('teardown:tunnel', result.steps || ['Removed tunnel ingress']);
    },
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepSkipped('teardown:tunnel', [`Tunnel cleanup warning: ${(err as Error).message}`])),
    ),
  );
}

/**
 * Remove Hume EVI config for workspace.
 */
function removeHumeEviConfig(
  humeConfig: any,
  placeholders: Record<string, string>,
): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: async () => {
      const { deleteHumeConfig } = await import('../hume.js');
      const result = await deleteHumeConfig(humeConfig, placeholders as any);
      return stepOk('teardown:hume', result.steps || ['Removed Hume EVI config']);
    },
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepSkipped('teardown:hume', [`Hume cleanup warning: ${(err as Error).message}`])),
    ),
  );
}

/**
 * PAN-7130: archive the issue's registry row once its folder is gone.
 */
function retireWorkspaceRow(issueId: string): Effect.Effect<StepResult> {
  return Effect.promise(async () => {
    const name = await retireIssueWorkspaceRow(issueId);
    return name
      ? stepOk('teardown:workspace-row', [`Archived workspace row ${name}`])
      : stepSkipped('teardown:workspace-row', ['No workspace row to archive']);
  });
}

/**
 * Full workspace teardown.
 */
export function teardownWorkspace(
  ctx: LifecycleContext,
  opts: TeardownOptions = {},
): Effect.Effect<StepResult[]> {
  return Effect.gen(function* () {
    const issueLower = ctx.issueId.toLowerCase();
    const workspacePath = findWorkspacePath(ctx.projectPath, issueLower);
    let shouldDeleteWorkspace = opts.deleteWorkspace !== false; // default true
    let membersKept = false;
    // PAN-7308: a deep-wipe is asked for by name; anything else keeps a database for 7 days from now.
    const volumes: VolumeFate = opts.discardWork ? { wipeVolumes: 'all' } : { wipeVolumes: 'caches', closeOut: true };
    const results: StepResult[] = [];

    // 1. Kill tmux sessions
    results.push(yield* killTmuxSessions(issueLower));

    // 2. Clear shadow state (always runs)
    results.push(yield* clearShadowState(ctx.issueId));

    // 3. Clear legacy planning directory (always runs)
    results.push(yield* clearLegacyPlanningDir(ctx.projectPath, issueLower));

    // 5-9: Workspace-specific cleanup
    if (workspacePath && existsSync(workspacePath)) {
      // 4. PAN-6944: a spanning issue deletes nothing (workspace, workers, members,
      // volumes) unless every member is merged and clean.
      let members: IssueMemberRoot[] = [];
      if (shouldDeleteWorkspace) {
        const gate = yield* Effect.promise(async () => (await import('../workspace-manager/member-teardown.js')).checkSpanningTeardown(ctx.issueId, workspacePath));
        if (gate.kind === 'refused') {
          results.push(stepFailed('teardown:members', `Kept the workspace and every member worktree: ${gate.reason}`));
          shouldDeleteWorkspace = false;
          membersKept = true;
        } else if (gate.kind === 'ready') {
          members = gate.members;
        }
      }

      // 4b. PAN-7304: a folder with unsaved work is never deleted by itself, whatever the ticket says.
      if (shouldDeleteWorkspace && !opts.discardWork) {
        for (const path of findAllWorkspacePaths(ctx.projectPath, issueLower)) {
          const lost = yield* Effect.promise(() => workLostByRemoval(path, ctx.issueId.toUpperCase(), path.endsWith('-strike') ? 'judged' : { projectPath: ctx.projectPath }));
          if (!lost) continue;
          yield* Effect.promise(() => reportKeptWorkspace(ctx.issueId, path, lost));
          results.push(stepSkipped('teardown:work-kept', [`Kept ${path}: ${lost}`]));
          shouldDeleteWorkspace = false;
          membersKept = true;
          break;
        }
      }

      // 5. Stop Docker containers (only if deleting workspace)
      if (shouldDeleteWorkspace && !opts.skipDocker) {
        results.push(yield* stopDocker(workspacePath, issueLower, volumes));
      }

      // 5b. Kill orphaned host processes (Vite, node) that survive Docker teardown
      if (shouldDeleteWorkspace) {
        results.push(yield* killOrphanedProcesses(workspacePath));
      }

      // 7-8: Project-specific cleanup (tunnel, Hume)
      if (shouldDeleteWorkspace && (opts.workspaceConfig?.tunnel || opts.workspaceConfig?.hume)) {
        const placeholders = buildPlaceholders(ctx, opts, workspacePath);

        if (opts.workspaceConfig.tunnel) {
          results.push(yield* removeTunnelConfig(opts.workspaceConfig.tunnel, placeholders));
        }
        if (opts.workspaceConfig.hume) {
          results.push(yield* removeHumeEviConfig(opts.workspaceConfig.hume, placeholders));
        }
      }

      // 8b. PAN-3920: registered workers' worktrees go only with the workspace.
      results.push(yield* removeWorkerWorktrees(ctx.projectPath, ctx.issueId, shouldDeleteWorkspace));

      // 9. Remove worktree + workspace directory (only if deleting workspace).
      if (shouldDeleteWorkspace) {
        // PAN-5218: the journal dies with the workspace; file any advisory follow-up still pending first.
        yield* Effect.promise(async () => {
          try {
            const { flushAdvisoryFollowupsBeforeReap } = await import('../cloister/advisory-followup-patrol.js');
            await flushAdvisoryFollowupsBeforeReap(ctx.issueId, workspacePath);
          } catch {
            // Never holds the teardown.
          }
        });
        // PAN-7991: the issue page still shows the times and the review afterwards. A deep-wipe keeps nothing.
        const homePath = join(ctx.projectPath, 'workspaces', `feature-${issueLower}`);
        const copyFailure = opts.discardWork ? null : yield* Effect.promise(() => keepFolderRecords(ctx.issueId, homePath).then(
          () => null, (error: unknown) => `its records could not be copied: ${error instanceof Error ? error.message : String(error)}`));
        if (copyFailure) {
          yield* Effect.promise(() => reportKeptWorkspace(ctx.issueId, homePath, copyFailure));
          results.push(stepSkipped('teardown:work-kept', [`Kept ${homePath}: ${copyFailure}`]));
          shouldDeleteWorkspace = false;
          membersKept = true;
        }
      }
      if (shouldDeleteWorkspace) {
        // PAN-6944: member worktrees first, each through its own clone; a failure keeps the home.
        const removal = members.length > 0
          ? yield* Effect.promise(async () => (await import('../workspace-manager/member-teardown.js')).removeMemberWorktrees(members))
          : null;
        if (removal) {
          results.push(removal.failure
            ? stepFailed('teardown:members', `Kept the home workspace: ${removal.failure}`)
            : stepOk('teardown:members', removal.actions));
          if (removal.failure) membersKept = true;
        }
        const allPaths = removal?.failure ? [] : findAllWorkspacePaths(ctx.projectPath, issueLower);
        for (const p of allPaths) {
          results.push(yield* removeWorktree(ctx.projectPath, p));
        }
      }
    } else {
      results.push(stepSkipped('teardown:workspace', ['No workspace found to clean up']));
      // PAN-3900: the directory can be gone (removed out of band) while its
      // Docker stack and compose networks remain. Tear them down by name.
      if (shouldDeleteWorkspace && !opts.skipDocker) {
        results.push(yield* teardownDockerByName(issueLower, volumes));
      }
    }

    // 9b. Strike worktrees are residue once the strike branch is merged —
    // remove them even when deleteWorkspace is gated off (PAN-1721). When
    // shouldDeleteWorkspace is true the loop above already removed them via
    // findAllWorkspacePaths.
    if (!shouldDeleteWorkspace) {
      results.push(yield* removeStrikeWorktrees(ctx.projectPath, issueLower, opts.discardWork === true));
    }

    // 9c. PAN-7130: archive the registry row once its folder is gone, whether
    // that happened just above or earlier out of band.
    results.push(yield* retireWorkspaceRow(ctx.issueId));

    // 10. Remove agent state
    results.push(yield* removeAgentState(issueLower));

    // 11. Delete branches. Feature branches only if explicitly requested;
    // the strike branch is always a candidate once merged to main (PAN-1721).
    results.push(yield* deleteStrikeBranch(ctx.projectPath, issueLower));
    // PAN-6944: a kept spanning workspace keeps its branches too.
    if (opts.deleteBranches && !membersKept) {
      const lost = opts.discardWork ? null : yield* Effect.promise(() => commitsLostByBranchRemoval(ctx.issueId.toUpperCase(), ctx.projectPath));
      results.push(lost
        ? stepSkipped('teardown:branches', [`Kept the branches of ${ctx.issueId}: ${lost}`])
        : yield* deleteBranches(ctx.projectPath, issueLower));
    }

    // 12. Prune checkpoint refs for this issue's agents.
    results.push(yield* pruneCheckpointRefs(ctx.projectPath, issueLower));

    // 13. Prune specialist registry entries for this issue.
    results.push(yield* pruneSpecialistRegistry(ctx.issueId));

    return results;
  });
}

function pruneSpecialistRegistry(issueId: string): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: async () => {
      const step = 'teardown:specialist-registry';
      const { pruneSpecialistRegistryEntriesForIssue } = await import('../cloister/specialists.js');
      const removed = pruneSpecialistRegistryEntriesForIssue(issueId);
      return removed > 0
        ? stepOk(step, [`Pruned ${removed} specialist registry entr${removed === 1 ? 'y' : 'ies'} for ${issueId}`])
        : stepSkipped(step, [`No specialist registry entries for ${issueId}`]);
    },
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepSkipped('teardown:specialist-registry', [`Specialist registry prune failed (non-fatal): ${(err as Error).message}`])),
    ),
  );
}

function pruneCheckpointRefs(projectPath: string, issueLower: string): Effect.Effect<StepResult> {
  return Effect.tryPromise({
    try: async () => {
      const step = 'teardown:checkpoint-refs';
      const { pruneCheckpointRefsForAgents } = await import('../checkpoint/checkpoint-manager.js');
      const agentIds = [`agent-${issueLower}`, `planning-${issueLower}`, `strike-${issueLower}`];
      const pruned = await pruneCheckpointRefsForAgents(projectPath, agentIds);
      return stepOk(step, [`Pruned ${pruned} checkpoint ref(s) for ${agentIds.join(', ')}`]);
    },
    catch: (err) => err,
  }).pipe(
    Effect.catch((err) =>
      Effect.succeed(stepFailed('teardown:checkpoint-refs', `Checkpoint prune failed: ${(err as Error).message}`)),
    ),
  );
}
