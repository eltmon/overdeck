import { exec, execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import { promisify } from 'node:util';

import { addWorktreeFrom } from '../git/worktree-admin.js';
import { hostGitEnv } from '../git/folder-git.js';
import { createActiveSlice } from '../xbrief/dag.js';
import { readWorkspacePlanSync } from '../xbrief/io.js';
import { resolveWorkspaceRepoRoots } from '../project-repos.js';
import { listAgentStates } from './queries.js';
import type { RegisteredSlotSpawn } from './spawn-prep.js';
import { spanningExclusion } from '../workspace-manager/spanning-exclusion.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile); // PAN-5702 (F-15): branches and paths as argv, never through a shell

export function assertRegisteredSlotCap(issueId: string, cap: number): void {
  if (!Number.isInteger(cap) || cap < 1) {
    throw new Error(`Registered slot cap must be a positive integer; got ${cap}.`);
  }

  const issueLower = issueId.toLowerCase();
  const slotAgentPattern = new RegExp(`^agent-${escapeRegExp(issueLower)}-slot-\\d+$`);
  const activeSlots = listAgentStates({ role: 'work' }).filter(agent =>
    slotAgentPattern.test(agent.id)
    && (agent.status === 'starting' || agent.status === 'running')
  );
  if (activeSlots.length >= cap) {
    throw new Error(
      `Registered slot cap reached for ${issueId}: ${activeSlots.length}/${cap} active slot agents.`
    );
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function buildRegisteredSlotPrompt(
  issueId: string,
  baseWorkspace: string,
  slot: RegisteredSlotSpawn,
  extraPrompt?: string,
): string {
  const doc = readWorkspacePlanSync(baseWorkspace);
  if (!doc) {
    throw new Error(
      `Registered slot spawn for ${issueId} requires a readable xBRIEF plan in ${baseWorkspace}.`,
    );
  }

  const slice = createActiveSlice(doc, {
    issueId: issueId.toUpperCase(),
    itemId: slot.slotItemId,
    currentItemIds: [slot.slotItemId],
  });
  const lines = [
    `# Registered Slot Assignment: ${slot.slotItemId}`,
    '',
    `Issue: ${issueId}`,
    `Slot: ${slot.slotIndex}`,
    `Agent: ${slot.agentId}`,
    `Branch: ${slot.branch}`,
    `Workspace: ${slot.workspace}`,
    '',
    'You are a registered slot work agent. Implement only the target xBRIEF item below, keep changes scoped to that item, and do not merge this slot branch yourself.',
    '',
    slice.prompt,
  ];
  const trimmedExtra = extraPrompt?.trim();
  if (trimmedExtra) lines.push('', '## Additional Foreman Instructions', trimmedExtra);
  return lines.join('\n');
}

export async function ensureRegisteredSlotWorktree(issueId: string, baseWorkspace: string, slot: RegisteredSlotSpawn): Promise<void> {
  const spanning = spanningExclusion(issueId, 'swarm slots'); // PAN-6944: before any worktree or branch is created
  if (spanning) throw new Error(`${spanning}; ${issueId} cannot get registered slot ${slot.slotIndex}.`);
  const repoRoots = resolveWorkspaceRepoRoots(issueId, baseWorkspace);
  const polyrepoRoots = repoRoots.filter(root => root.isPolyrepo);
  if (polyrepoRoots.length > 0) {
    const expected = polyrepoRoots.map(root => ({
      ...root,
      target: `${slot.workspace}/${root.dir.slice(baseWorkspace.length + 1).split('/')[0]}`,
    }));
    if (existsSync(slot.workspace)) {
      const missing = expected.filter(root => !existsSync(`${root.target}/.git`));
      if (missing.length === 0) {
        const branches = await Promise.all(expected.map(async root => {
          try {
            return (await execAsync('git branch --show-current', { cwd: root.target, env: await hostGitEnv(root.target) })).stdout.trim();
          } catch {
            return '';
          }
        }));
        if (branches.every(branch => branch === slot.branch)) return;
      }
      throw new Error(`Registered polyrepo slot workspace is incomplete at ${slot.workspace}; run pan swarm reset before dispatching it.`);
    }
    await mkdir(slot.workspace, { recursive: true });
    try {
      for (const root of expected) {
        const branchExists = await gitBranchExists(root.dir, slot.branch);
        const args = branchExists
          // An existing local branch: git sets no upstream and rejects --no-track.
          ? ['--', root.target, slot.branch]
          : ['--no-track', '-b', slot.branch, '--', root.target, root.sourceBranch];
        await addWorktreeFrom(root.dir, root.target, args);
      }
    } catch (error) {
      throw new Error(`Could not create isolated polyrepo slot workspace ${slot.workspace}: ${error instanceof Error ? error.message : String(error)}`);
    }
    return;
  }

  if (existsSync(slot.workspace)) {
    let branch = '';
    try {
      branch = (await execAsync('git branch --show-current', { cwd: slot.workspace, env: await hostGitEnv(slot.workspace) })).stdout.trim();
    } catch { /* handled by the stale-workspace error below */ }
    if (branch === slot.branch) return;
    throw new Error(`Registered slot workspace is incomplete at ${slot.workspace}; run pan swarm reset before dispatching it.`);
  }
  await mkdir(dirname(slot.workspace), { recursive: true });
  const branchExists = await gitBranchExists(baseWorkspace, slot.branch);
  if (branchExists && !(await gitRefsEqual(baseWorkspace, slot.branch, repoRoots[0].sourceBranch))) {
    throw new Error(`Registered slot branch ${slot.branch} is not at ${repoRoots[0].sourceBranch}; refusing to reuse stale work.`);
  }
  const args = branchExists
    // An existing local branch: git sets no upstream and rejects --no-track.
    ? ['--', slot.workspace, slot.branch]
    : ['--no-track', '-b', slot.branch, '--', slot.workspace, repoRoots[0].sourceBranch];
  await addWorktreeFrom(baseWorkspace, slot.workspace, args);
}

async function gitBranchExists(workspace: string, branch: string): Promise<boolean> {
  try {
    await execFileAsync('git', ['show-ref', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: workspace, env: await hostGitEnv(workspace) });
    return true;
  } catch {
    return false;
  }
}

async function gitRefsEqual(workspace: string, left: string, right: string): Promise<boolean> {
  try {
    const env = await hostGitEnv(workspace);
    const [leftResult, rightResult] = await Promise.all([
      execFileAsync('git', ['rev-parse', '--verify', '--end-of-options', left], { cwd: workspace, env }),
      execFileAsync('git', ['rev-parse', '--verify', '--end-of-options', right], { cwd: workspace, env }),
    ]);
    return leftResult.stdout.trim() === rightResult.stdout.trim();
  } catch {
    return false;
  }
}
