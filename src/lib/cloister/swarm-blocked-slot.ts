import { execFile } from 'node:child_process';
import { lstat, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { promisify } from 'node:util';

import { resolveWorkspaceRepoRoots } from '../project-repos.js';
import { workspaceRootGitEnv } from '../git/trusted-git-env.js';
import { ensureRegisteredSlotWorktree } from '../agents/registered-slot-spawn.js';
import type { SlotReconcileResult } from './swarm-slot-reconcile.js';
import type { XBriefDocument } from '../xbrief/types.js';
import { releaseBlockedSwarmSlot } from './deacon-swarm-record.js';
import type { ArchivedBlockedSlot, CoordinateSwarmSlotsDeps } from './deacon-swarm-types.js';

const execFileAsync = promisify(execFile);

export async function prepareReleasedSwarmSlot(
  issueId: string,
  workspacePath: string,
  slotIndex: number,
  itemId: string,
  branch: string,
): Promise<void> {
  await ensureRegisteredSlotWorktree(issueId, workspacePath, {
    agentId: `agent-${issueId.toLowerCase()}-slot-${slotIndex}`,
    branch,
    workspace: `${workspacePath}-slot-${slotIndex}`,
    slotIndex,
    slotItemId: itemId,
  });
}

export async function defaultIsSlotBranchPushed(
  workspacePath: string,
  issueId: string,
  branch: string,
): Promise<boolean> {
  const slotIndex = branch.match(/-slot-(\d+)(?:-attempt-\d+)?$/)?.[1];
  if (!slotIndex) return false;
  const roots = resolveWorkspaceRepoRoots(issueId, `${workspacePath}-slot-${slotIndex}`);
  if (roots.length === 0 || roots.some(root => root.degradedPolyrepo)) return false;
  try {
    const durable = await Promise.all(roots.map(async root => {
      await refreshDurableSlotRef(root.dir, branch, await workspaceRootGitEnv(issueId, root));
      return true;
    }));
    return durable.every(Boolean);
  } catch {
    return false;
  }
}

export async function releaseBlockedSlots(
  issueId: string,
  workspacePath: string,
  doc: XBriefDocument,
  reconciled: SlotReconcileResult,
  deps: Pick<CoordinateSwarmSlotsDeps, 'listSessionNames' | 'isPaneDead' | 'isSlotWorktreeClean'>
    & Partial<Pick<CoordinateSwarmSlotsDeps, 'isSlotBranchPushed' | 'archiveBlockedSlot' | 'prepareReleasedSlot'>>,
): Promise<string[]> {
  const actions: string[] = [];
  const blockedItemIds = new Set(doc.plan.items.filter(item => item.status === 'blocked').map(item => item.id));
  if (blockedItemIds.size === 0) return actions;

  const sessionNames = new Set(await deps.listSessionNames());
  for (const slot of reconciled.inFlight.filter(candidate => blockedItemIds.has(candidate.itemId))) {
    const agentId = slot.agentId ?? `agent-${issueId.toLowerCase()}-slot-${slot.slotIndex}`;
    if (sessionNames.has(agentId) && !(await deps.isPaneDead(agentId))) continue;
    if (!slot.branch) {
      actions.push(`[swarm] needs-you ${issueId}: blocked slot ${slot.slotIndex} has no branch; preserving assignment`);
      continue;
    }
    const clean = await deps.isSlotWorktreeClean(`${workspacePath}-slot-${slot.slotIndex}`).catch(() => false);
    const pushed = await (deps.isSlotBranchPushed ?? defaultIsSlotBranchPushed)(
      workspacePath,
      issueId,
      slot.branch,
    ).catch(() => false);
    if (!clean || !pushed) {
      const reason = !clean ? 'uncommitted work' : 'unpushed or unverifiable work';
      actions.push(`[swarm] needs-you ${issueId}: blocked slot ${slot.slotIndex} has ${reason}; preserving assignment`);
      continue;
    }
    let archived: ArchivedBlockedSlot;
    try {
      archived = await (deps.archiveBlockedSlot ?? archiveBlockedSwarmSlot)(
        issueId,
        workspacePath,
        slot.slotIndex,
        slot.branch,
      );
    } catch (error) {
      // PAN-6788: a refusal moved nothing, so the slot keeps its assignment and the operator decides.
      // Any other failure (fetch, push, rename) still fails the tick, which drives the advance cooldown.
      if (!(error instanceof SlotArchiveRefusedError)) throw error;
      actions.push(`[swarm] needs-you ${issueId}: blocked slot ${slot.slotIndex} could not be archived (${error.message}); preserving assignment`);
      continue;
    }
    await releaseBlockedSwarmSlot(workspacePath, issueId, slot.slotIndex, slot.itemId, slot.branch, archived);
    await (deps.prepareReleasedSlot ?? prepareReleasedSwarmSlot)(
      issueId,
      workspacePath,
      slot.slotIndex,
      slot.itemId,
      archived.replacementBranch,
    );
    actions.push(`[swarm] released blocked slot ${slot.slotIndex} (item ${slot.itemId}) for ${issueId}: archived as ${archived.archivedBranch} and prepared ${archived.replacementBranch}`);
  }
  reconciled.inFlight = reconciled.inFlight.filter(slot => !blockedItemIds.has(slot.itemId));
  return actions;
}

/**
 * PAN-6788: `archiveBlockedSwarmSlot` refused the slot before it fetched, pushed or moved anything,
 * so the slot and its assignment are exactly as they were.
 */
export class SlotArchiveRefusedError extends Error {
  constructor(slotIndex: number, reason: string) {
    super(`Cannot archive blocked slot ${slotIndex}: ${reason}`);
    this.name = 'SlotArchiveRefusedError';
  }
}

/**
 * PAN-6788: `dir`'s `.git` must be a file naming `admin`, the worktree admin `trustedGitDir` found
 * from the registered checkout. Anything else could make a later git command follow the agent's file
 * to a repository the slot does not own.
 */
async function assertSlotGitFileNamesAdmin(slotIndex: number, dir: string, admin: string): Promise<void> {
  const dotGit = join(dir, '.git');
  const stat = await lstat(dotGit).catch(() => null);
  if (!stat?.isFile()) throw new SlotArchiveRefusedError(slotIndex, `${dotGit} is not a worktree .git file.`);
  const named = /^gitdir:\s*(.+?)\s*$/m.exec(await readFile(dotGit, 'utf8'))?.[1];
  const resolved = named ? await realpath(resolve(dir, named)).catch(() => null) : null;
  if (resolved === null || resolved !== await realpath(admin)) {
    throw new SlotArchiveRefusedError(slotIndex, `${dotGit} does not name its registered worktree admin ${admin}.`);
  }
}

/** Preserve a blocked attempt and provision a unique branch identity for slot reuse. */
export async function archiveBlockedSwarmSlot(
  issueId: string,
  workspacePath: string,
  slotIndex: number,
  branch: string,
  now = new Date(),
): Promise<ArchivedBlockedSlot> {
  const releasedAt = now.toISOString();
  const suffix = releasedAt.replace(/[-:.TZ]/g, '');
  const slotWorkspace = `${workspacePath}-slot-${slotIndex}`;
  const archivedWorktree = `${slotWorkspace}-blocked-${suffix}`;
  const archivedBranch = `${branch}-blocked-${suffix}`;
  const replacementBranch = `feature/${issueId.toLowerCase()}-slot-${slotIndex}-attempt-${suffix}`;
  const slotRoots = resolveWorkspaceRepoRoots(issueId, slotWorkspace);
  const baseRoots = new Map(resolveWorkspaceRepoRoots(issueId, workspacePath)
    .map(root => [root.repoKey, root]));

  if (slotRoots.length === 0 || slotRoots.some(root => root.degradedPolyrepo)) {
    throw new SlotArchiveRefusedError(slotIndex, 'repository roots are unavailable.');
  }

  // PAN-6772: every git process runs through the git dir the registered
  // checkout records for the repository, never a slot root's own `.git` file,
  // whose config could redirect `origin` or run a filter on the host. A root
  // that is no worktree of it throws here, before any git runs.
  let slotEnvs: Map<string, NodeJS.ProcessEnv>;
  let baseEnvs: Map<string, NodeJS.ProcessEnv>;
  try {
    slotEnvs = new Map<string, NodeJS.ProcessEnv>();
    for (const root of slotRoots) slotEnvs.set(root.repoKey, await workspaceRootGitEnv(issueId, root));
    baseEnvs = new Map<string, NodeJS.ProcessEnv>();
    for (const root of baseRoots.values()) baseEnvs.set(root.repoKey, await workspaceRootGitEnv(issueId, root));
  } catch (error) {
    throw new SlotArchiveRefusedError(slotIndex, error instanceof Error ? error.message : String(error));
  }

  // PAN-6788: refuse before anything moves when a member has no base repository, or its `.git` is
  // not the file the registered checkout's admin names.
  for (const root of slotRoots) {
    if (!baseRoots.has(root.repoKey)) throw new SlotArchiveRefusedError(slotIndex, `missing base repository ${root.repoKey}.`);
    await assertSlotGitFileNamesAdmin(slotIndex, root.dir, slotEnvs.get(root.repoKey)!.GIT_DIR!);
  }

  // Copy the freshly queried remote tip to an attempt-specific archive. The
  // original local and remote refs remain untouched; replacement work uses a
  // new branch identity.
  for (const root of slotRoots) {
    const env = slotEnvs.get(root.repoKey)!;
    const remoteRef = await refreshDurableSlotRef(root.dir, branch, env);
    await execFileAsync('git', [
      'push',
      'origin',
      `${remoteRef}:refs/heads/${archivedBranch}`,
    ], { cwd: root.dir, env });
  }

  await rename(slotWorkspace, archivedWorktree);
  for (const root of slotRoots) {
    const baseRoot = baseRoots.get(root.repoKey);
    if (!baseRoot) throw new Error(`Cannot archive blocked slot ${slotIndex}: missing base repository ${root.repoKey}.`);
    const nestedPath = relative(slotWorkspace, root.dir);
    const archivedRoot = nestedPath ? resolve(archivedWorktree, nestedPath) : archivedWorktree;
    const baseEnv = baseEnvs.get(root.repoKey);
    // PAN-6788: point the admin resolved before the rename at the moved root. `git worktree repair
    // <path>` would follow the moved root's `.git`, which the agent can rewrite; that file already
    // names this admin (checked above) and the rename kept its parent, so it needs no write. In place:
    // never rename over a file a sandbox may mount (PAN-6734).
    await writeFile(join(slotEnvs.get(root.repoKey)!.GIT_DIR!, 'gitdir'), `${join(archivedRoot, '.git')}\n`);
    await execFileAsync('git', ['branch', '--no-track', archivedBranch, branch], { cwd: baseRoot.dir, env: baseEnv });
    // The admin now names the moved root, so it resolves again.
    const archivedEnv = await workspaceRootGitEnv(issueId, { repoKey: root.repoKey, dir: archivedRoot });
    await execFileAsync('git', ['switch', archivedBranch], { cwd: archivedRoot, env: archivedEnv });
  }

  return { archivedBranch, archivedWorktree, replacementBranch, releasedAt };
}

async function refreshDurableSlotRef(workspace: string, branch: string, env: NodeJS.ProcessEnv): Promise<string> {
  const remoteRef = `refs/remotes/origin/${branch}`;
  await execFileAsync('git', [
    'fetch',
    '--no-tags',
    'origin',
    `+refs/heads/${branch}:${remoteRef}`,
  ], { cwd: workspace, env });
  await execFileAsync('git', [
    'merge-base',
    '--is-ancestor',
    `refs/heads/${branch}`,
    remoteRef,
  ], { cwd: workspace, env });
  return remoteRef;
}
