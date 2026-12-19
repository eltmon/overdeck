/**
 * Outside-PR detection (PAN-4605): an open PR on an issue's pipeline branch
 * that no pipeline workspace ever picked up.
 *
 * The webhook starts the review pipeline only for an issue that has a
 * `workspaces/feature-<issue>` worktree. A PR pushed from anywhere else — a
 * supervised `pan handoff --cwd` worktree is the usual case — answered
 * `no-workspace` and was silently dropped: never verified, never reviewed,
 * and nobody told. These helpers turn that situation into a derived read
 * (`prOutsidePipeline` on the issue's derived state) plus the exact operator
 * fix, so the dashboard and `pan show` can surface it.
 *
 * Contract: everything here is read-only and never throws into a loader.
 * Keep the imports light — no workspace-manager, no dashboard code — so the
 * derived-state loader and the adoption core can both import it.
 */
import { existsSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { join, resolve, sep } from 'node:path';

import type { DerivedPrOutsidePipeline } from '@overdeck/contracts';

import { lastPipelineEntry } from '../cloister/pipeline-journal.js';
import { loadWorkspaceMetadata } from '../remote/workspace-metadata.js';
import { getWorkspaceForIssue } from '../workspaces/resolver.js';

/** A live conversation whose transcript is this old is idle: the operator must look. */
const CONVERSATION_IDLE_MS = 30 * 60_000;

/** A live conversation in the worktree that holds the branch (PAN-6824). */
export interface WorktreeConversation {
  readonly name: string;
  readonly working: boolean;
}

/** Test seam for `pipelineWorkspacePath`. */
export interface PipelineWorkspaceDeps {
  /** The registry row path for an issue, or null. Default: `getWorkspaceForIssue(ID)?.path`. */
  readonly registryPath?: (issueId: string) => string | null;
  /** Non-null when the issue's workspace is remote. Default: `loadWorkspaceMetadata(ID)` with `location: 'remote'`. */
  readonly remoteMetadata?: (issueId: string) => { vmName?: string } | null;
  /** The live conversation in a worktree, or null. Default: `liveWorktreeConversation`. */
  readonly liveConversation?: (issueId: string, worktreePath: string) => Promise<WorktreeConversation | null>;
}

/** The canonical pipeline branch for an issue. */
export function pipelineBranchFor(issueId: string): string {
  return `feature/${issueId.toLowerCase()}`;
}

/**
 * The path of a worktree (other than `excludePath`) that has `branch` checked out,
 * parsed from `git worktree list --porcelain` output; null when none. Pure.
 * Skips entries marked `prunable`.
 */
export function findBranchWorktree(porcelain: string, branch: string, excludePath: string): string | null {
  const wantedRef = `refs/heads/${branch}`;
  const excluded = resolve(excludePath);
  for (const block of porcelain.split(/\n\s*\n/)) {
    let path: string | null = null;
    let ref: string | null = null;
    let prunable = false;
    for (const line of block.split('\n')) {
      if (line.startsWith('worktree ')) path = line.slice('worktree '.length).trim();
      else if (line.startsWith('branch ')) ref = line.slice('branch '.length).trim();
      else if (line === 'prunable' || line.startsWith('prunable ')) prunable = true;
    }
    if (!path || ref !== wantedRef || prunable) continue;
    if (resolve(path) === excluded) continue;
    return path;
  }
  return null;
}

/** Operator-facing fix paragraph. Pure. */
export function prOutsidePipelineFix(input: {
  issueId: string;
  prNumber: number;
  projectPath: string;
  worktreePath?: string;
  conversation?: WorktreeConversation;
}): string {
  const id = input.issueId.toUpperCase();
  const branch = pipelineBranchFor(input.issueId);
  if (input.worktreePath && input.conversation?.working) {
    // PAN-6824: detaching the worktree under a working session strands its next commits.
    return `Conversation ${input.conversation.name} is still working on PR #${input.prNumber} (${branch}) in ${input.worktreePath}, so nothing has verified or reviewed it yet. Let it finish, and do not detach that worktree. When it is done, it must push its commits, run \`git switch --detach\` there, then \`pan review request ${id}\`.`;
  }
  if (input.worktreePath) {
    const idle = input.conversation ? `Conversation ${input.conversation.name} is open there but idle: check that it has finished. ` : '';
    // PAN-4785: detaching releases the branch and keeps the worktree and its files.
    return `PR #${input.prNumber} (${branch}) is checked out in ${input.worktreePath}, so Overdeck cannot create the pipeline workspace and nothing has verified or reviewed it. ${idle}Push any unpushed commits on ${branch}, run \`git -C ${input.worktreePath} switch --detach\` (the branch and the worktree stay), then \`pan review request ${id}\`.`;
  }
  return `PR #${input.prNumber} (${branch}) was opened outside a pipeline workspace and nothing has verified or reviewed it. Run \`pan review request ${id}\` to adopt the branch into a workspace and start verification.`;
}

function defaultRegistryPath(issueId: string): string | null {
  return getWorkspaceForIssue(issueId)?.path ?? null;
}

function defaultRemoteMetadata(issueId: string): { vmName?: string } | null {
  const metadata = loadWorkspaceMetadata(issueId);
  return metadata?.location === 'remote' ? { vmName: metadata.vmName } : null;
}

/**
 * The issue's usable pipeline workspace path, or null. Candidates, in order: the
 * registry row path and `<projectPath>/workspaces/feature-<lower>`; the first
 * candidate containing `.git` wins — a registry row whose directory is missing
 * or has no `.git` is NOT a workspace. A remote workspace returns the sentinel
 * `remote:<vmName>` so callers treat it as present without reading a journal.
 */
export function pipelineWorkspacePath(
  issueId: string,
  projectPath: string,
  deps: PipelineWorkspaceDeps = {},
): string | null {
  const upper = issueId.toUpperCase();
  const remote = (deps.remoteMetadata ?? defaultRemoteMetadata)(upper);
  if (remote) return `remote:${remote.vmName ?? ''}`;

  const candidates = [
    (deps.registryPath ?? defaultRegistryPath)(upper),
    join(projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`),
  ];
  for (const candidate of candidates) {
    if (candidate && existsSync(join(candidate, '.git'))) return candidate;
  }
  return null;
}

/**
 * PAN-6824: the live conversation that runs in `worktreePath`, linked to the
 * issue or with cost recorded on it (PAN-6829): a working one, else the newest idle one, else null. An open
 * session is not proof of work, so `working` needs the terminal backend's
 * `working` state or a recent transcript write. Both are readable from a CLI
 * process (`pan show`), unlike `idleAgeMs`, whose mirror lives in the dashboard.
 * A failed read answers null, so the caller keeps the plain fix. Lazy imports
 * keep this module light (see the header).
 */
async function liveWorktreeConversation(issueId: string, worktreePath: string): Promise<WorktreeConversation | null> {
  let idle: WorktreeConversation | null = null;
  try {
    const [{ getConversationByTmuxSession, listIssueConversations }, { listIssueCostConversations }, { resolveJsonlPath }, { isAlive, isConfirmedDead }] = await Promise.all([
      import('./conversations.js'),
      import('../costs/issue-conversations.js'),
      import('../agents/transcript-resolver.js'),
      import('../agents/liveness.js'),
    ]);
    const root = resolve(worktreePath);
    const linked = listIssueConversations(issueId);
    const names = new Set(linked.map((conversation) => conversation.name));
    const unlinked = listIssueCostConversations(issueId).flatMap((session) => {
      const conversation = getConversationByTmuxSession(session);
      return conversation && !names.has(conversation.name) ? [conversation] : [];
    });
    for (const conversation of [...linked, ...unlinked]) {
      const cwd = resolve(conversation.cwd);
      if (cwd !== root && !cwd.startsWith(root + sep)) continue;
      // A conversation has no agent state, so the probe takes its harness from the row (PAN-3879).
      const harness = conversation.harness ?? 'claude-code';
      const session = conversation.tmuxSession || `conv-${conversation.name}`;
      const verdict = await isAlive(session, { readHarness: () => harness });
      // An inconclusive probe is not death: name the conversation rather than hide it.
      if (isConfirmedDead(verdict)) continue;
      const transcript = await resolveJsonlPath(session, conversation.cwd);
      const writtenAt = transcript ? await stat(transcript).then((file) => file.mtimeMs, () => 0) : 0;
      if ((verdict.alive && verdict.backendState === 'working') || Date.now() - writtenAt < CONVERSATION_IDLE_MS) {
        return { name: conversation.name, working: true };
      }
      idle ??= { name: conversation.name, working: false };
    }
  } catch (err) {
    console.warn(`[pr-outside-pipeline] Could not check conversations for ${issueId}: ${err instanceof Error ? err.message : String(err)}`);
  }
  return idle;
}

/**
 * The derived detail for one issue, or undefined. `listWorktrees` is called lazily
 * (only when the attention qualifies) and is memoized by the caller per loader run.
 */
export async function readPrOutsidePipeline(input: {
  issueId: string;
  projectPath: string;
  prNumber: number;
  listWorktrees: () => Promise<string>;
  deps?: PipelineWorkspaceDeps;
}): Promise<DerivedPrOutsidePipeline | undefined> {
  const { issueId, projectPath, prNumber } = input;
  try {
    const workspace = pipelineWorkspacePath(issueId, projectPath, input.deps);
    if (workspace?.startsWith('remote:')) return undefined;
    if (workspace) {
      const entry = lastPipelineEntry(workspace);
      if (entry?.type !== 'workspace.adoption-failed') return undefined;
      return { prNumber, fix: String(entry.data?.['fix'] ?? prOutsidePipelineFix({ issueId, prNumber, projectPath })) };
    }

    const worktreePath = findBranchWorktree(
      await input.listWorktrees(),
      pipelineBranchFor(issueId),
      join(projectPath, 'workspaces', `feature-${issueId.toLowerCase()}`),
    );
    const conversation = worktreePath
      ? await (input.deps?.liveConversation ?? liveWorktreeConversation)(issueId, worktreePath)
      : null;
    return {
      prNumber,
      fix: prOutsidePipelineFix({
        issueId, prNumber, projectPath, ...(worktreePath ? { worktreePath } : {}), ...(conversation ? { conversation } : {}),
      }),
      ...(worktreePath ? { worktreePath } : {}),
      ...(conversation?.working ? { workingConversation: conversation.name } : {}),
    };
  } catch {
    return { prNumber, fix: prOutsidePipelineFix({ issueId, prNumber, projectPath }) };
  }
}
