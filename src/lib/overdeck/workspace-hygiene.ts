import { exec } from 'node:child_process';
import { existsSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { Effect, Stream } from 'effect';
import { HttpServerResponse } from 'effect/unstable/http';

import { jsonResponse } from '../../dashboard/server/http-helpers.js';
import { saveAgentStateAndEmitEvent } from '../../dashboard/server/services/agent-projection.js';
import { getSharedIssueService } from '../../dashboard/server/services/issue-service-singleton.js';
import { deleteLocalBranch } from '../git/branch-delete.js';
import { parseIssueId } from '../issue-id.js';
import { operatorInterventionEvent } from '../operator-interventions.js';
import { getAgentState } from '../agents.js';
import {
  getIssueForCleanup,
  isOrphanedIssue,
  runDestructiveIssueLifecycle,
} from './issue-transitions.js';
import { requireIssueHome, requireIssueProjectPath } from '../issue-home.js';
import { issueProjectConfig, issueProjectPath } from '../issue-project-path.js';
import { getWorkspaceForIssue } from '../workspaces/resolver.js';
import { archiveWorkspace } from '../workspaces/writer.js';
import { confirmClosedForRemoval } from '../cloister/issue-closed.js';
import { workLostByRemoval } from '../workspaces/removal-guard.js';
import { removeWorkspaceDirectory } from '../workspace-manager/remove-directory.js';

const execAsync = promisify(exec);

/**
 * PAN-1990: archive (never delete) the issue's workspace row. Row and memory
 * home survive directory/stack teardown on both the cleanup and deep-wipe
 * paths; only is_archived flips. Non-fatal — a missing row (not yet
 * backfilled) or a write failure must never block the destructive teardown
 * this function is called alongside.
 */
export async function archiveIssueWorkspaceRow(issueId: string): Promise<void> {
  try {
    const row = getWorkspaceForIssue(issueId);
    if (row) await archiveWorkspace(row.id);
  } catch { /* non-fatal */ }
}

type EventStoreLike = {
  append(event: Record<string, unknown>): Effect.Effect<unknown, unknown>;
  appendAsync(event: Record<string, unknown>): Effect.Effect<unknown, unknown>;
};

function getIssueDataService() {
  return getSharedIssueService();
}

export async function cleanupAgentStateDirs(dirs: string[]): Promise<void> {
  for (const dir of dirs) {
    if (existsSync(dir)) await rm(dir, { recursive: true, force: true });
  }
}

export async function removeCompletionMarker(markerPath: string): Promise<void> {
  if (existsSync(markerPath)) await rm(markerPath);
}

export async function cleanupWorkspaceForIssue(rawId: string, eventStore: EventStoreLike): Promise<HttpServerResponse.HttpServerResponse> {
  const parsedIssueId = parseIssueId(rawId);
  if (!parsedIssueId) {
    return jsonResponse({ error: 'Invalid issue id: ' + rawId }, { status: 400 });
  }
  const id = parsedIssueId.raw.toUpperCase();
  const issue = getIssueForCleanup(id);
  if (!issue || !isOrphanedIssue(issue)) {
    return jsonResponse({ error: 'Cleanup is only allowed for closed/orphaned issues' }, { status: 409 });
  }
  // PAN-7311: the row above is cached, and the person who asks sees "closed", not the files in the folder.
  requireIssueHome(id);
  const projectRoot = issueProjectPath(id);
  const folder = projectRoot ? join(projectRoot, 'workspaces', `feature-${id.toLowerCase()}`) : null;
  if (projectRoot && folder && existsSync(folder)) {
    const keep = await workLostByRemoval(folder, id, { projectPath: projectRoot }) ?? await confirmClosedForRemoval(id);
    if (keep) return jsonResponse({ error: `Kept the workspace: ${keep}. To delete it anyway, run \`pan workspace destroy ${id}\`; if git no longer knows the folder, delete ${folder} yourself.` }, { status: 409 });
  }
  const cleanupLog: string[] = [];

  const issueLower = id.toLowerCase();

  // PAN-3900: tear the workspace's Docker stack and compose networks down
  // before the worktree goes. Removing only the directory leaks the stack's
  // bridge network, and nothing reaches it by path afterwards.
  try {
    const { teardownWorkspaceDockerByName } = await import('../workspace-manager/docker.js');
    // The operator's cleanup deletes the workspace and branch, so the caches go too (PAN-5959);
    // the button does not say what is in a database, so that one stays for 7 days (PAN-7308).
    const teardown = await teardownWorkspaceDockerByName(issueLower, { wipeVolumes: 'caches' });
    cleanupLog.push(...teardown.steps);
  } catch (error) {
    cleanupLog.push(`Docker teardown attempted (${error instanceof Error ? error.message.split('\n')[0] : String(error)})`);
  }

  // Git worktree/workspace and agent dir cleanup (all async with meaningful branching on error)
  if (projectRoot) {
    const workspacePath = join(projectRoot, 'workspaces', `feature-${issueLower}`);
    // Root-owned files the containers wrote make a plain removal fail partway;
    // the removal door retries them through Docker. A removal that still
    // fails stops the cleanup and says so (PAN-5959).
    const removeDirectory = async (): Promise<string | null> => {
      try {
        await removeWorkspaceDirectory(workspacePath);
        cleanupLog.push(`Removed directory: ${workspacePath}`);
        // Git still lists the removed folder as a worktree, which makes the
        // `git branch -D` below refuse with "used by worktree".
        await execAsync('git worktree prune', { cwd: projectRoot, encoding: 'utf-8', timeout: 30_000 }).catch(() => {});
        return null;
      } catch (error) {
        return error instanceof Error ? error.message : String(error);
      }
    };
    let removalError: string | null = null;
    try {
      const worktreeList = await execAsync('git worktree list --porcelain', { cwd: projectRoot, encoding: 'utf-8' });
      if (worktreeList.stdout.includes(workspacePath)) {
        await execAsync(`git worktree remove "${workspacePath}" --force`, { cwd: projectRoot, encoding: 'utf-8' });
        cleanupLog.push(`Removed git worktree: ${workspacePath}`);
      } else if (existsSync(workspacePath)) {
        removalError = await removeDirectory();
      }
    } catch {
      if (existsSync(workspacePath)) {
        removalError = await removeDirectory();
      }
    }
    if (removalError !== null) {
      cleanupLog.push(`Failed to remove directory: ${workspacePath}`);
      return jsonResponse(
        {
          error: `Could not remove the workspace directory ${workspacePath}: ${removalError}. `
            + 'The Docker stack and its volumes are already removed and the directory may be partly deleted; '
            + 'the branch and agent state are kept. Retry the cleanup to finish.',
          cleanupLog,
        },
        { status: 500 },
      );
    }

    const branchName = `feature/${issueLower}`;
    // PAN-6734: deleteLocalBranch, since `git branch -D` replaces the shared config file.
    try {
      if ((await deleteLocalBranch(projectRoot, branchName, { force: true })) === 'deleted') {
        cleanupLog.push(`Deleted local branch: ${branchName}`);
      }
    } catch { /* Git unavailable */ }
  }

  const agentDir = join(homedir(), '.overdeck', 'agents', `agent-${issueLower}`);
  if (existsSync(agentDir)) {
    await execAsync(`rm -rf "${agentDir}"`, { encoding: 'utf-8' });
    cleanupLog.push(`Removed agent state: ${agentDir}`);
  }

  await archiveIssueWorkspaceRow(id);

  await Effect.runPromise(eventStore.append({
    type: 'workspace.deleted',
    timestamp: new Date().toISOString(),
    payload: { issueId: id },
  }));

  return jsonResponse({
    success: true,
    message: `Workspace cleaned up for ${id}`,
    cleanupLog,
  });
}

export async function deepWipeIssue(
  id: string,
  body: unknown,
  eventStore: EventStoreLike,
): Promise<HttpServerResponse.HttpServerResponse> {
  if (!parseIssueId(id)) {
    return jsonResponse({ error: 'Invalid issue id: ' + id }, { status: 400 });
  }

  const { deleteWorkspace = true } = body as any || {};
  requireIssueProjectPath(id); // before the stream opens: nothing is wiped, no pull request is closed

  // PAN-1908: capture agent state before destruction so the stopped event can
  // be projected through the transactional boundary after the wipe succeeds.
  const workAgentId = `agent-${id.toLowerCase()}`;
  const planningAgentId = `planning-${id.toLowerCase()}`;
  const workAgentStateBeforeWipe = getAgentState(workAgentId);

  const encoder = new TextEncoder();
  const nodeStream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const sendEvent = (data: Record<string, unknown>) => {
        controller.enqueue(encoder.encode(`data: ${JSON.stringify(data)}\n\n`));
      };

      sendEvent({ type: 'started', issueId: id });

      await Effect.runPromise(eventStore.append({
        type: 'workspace.wipe_started',
        timestamp: new Date().toISOString(),
        payload: { issueId: id },
      }));

      const result = await runDestructiveIssueLifecycle(id, 'reset', {
        deleteWorkspace,
        onProgress: sendEvent,
      });

      if (result.success) {
        await archiveIssueWorkspaceRow(id.toUpperCase());
        await Effect.runPromise(eventStore.appendAsync(operatorInterventionEvent({
          issueId: id.toUpperCase(),
          kind: 'deep_wipe',
          source: 'dashboard',
        })));
        // PAN-1908: write-through projection for the real work agent.
        if (workAgentStateBeforeWipe) {
          try {
            saveAgentStateAndEmitEvent(workAgentStateBeforeWipe, {
              type: 'agent.stopped',
              timestamp: new Date().toISOString(),
              payload: { agentId: workAgentId, issueId: workAgentStateBeforeWipe.issueId },
            });
          } catch { /* non-fatal */ }
        }
        // Planning sessions are not agents in the runtime registry; keep raw emit.
        try {
          await Effect.runPromise(eventStore.append({
            type: 'agent.stopped',
            timestamp: new Date().toISOString(),
            payload: { agentId: planningAgentId },
          } as any));
        } catch { /* non-fatal */ }
        await Effect.runPromise(eventStore.append({
          type: 'issue.statusChanged',
          timestamp: new Date().toISOString(),
          payload: { issueId: id, status: 'Todo', canonicalStatus: 'todo' },
        }));
        await Effect.runPromise(eventStore.append({
          type: 'workspace.destroyed',
          timestamp: new Date().toISOString(),
          payload: { issueId: id },
        }));
        try { getIssueDataService().patchIssue(id, { status: 'Todo', canonicalStatus: 'todo' }); } catch { /* non-fatal */ }
        sendEvent({ type: 'complete', message: `Reset completed for ${id}` });
      } else {
        sendEvent({ type: 'error', error: result.error || 'Reset failed' });
      }
      controller.close();
    },
  });

  const effectStream = Stream.fromReadableStream<Uint8Array, unknown>({
    evaluate: () => nodeStream,
    onError: (err) => err,
  });

  return HttpServerResponse.stream(effectStream, {
    headers: {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    },
  });
}

export async function copySettingsToWorkspace(id: string): Promise<HttpServerResponse.HttpServerResponse> {
  if (!parseIssueId(id)) {
    return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
  }

  const workspacePath = join(requireIssueProjectPath(id), 'workspaces', `feature-${id.toLowerCase()}`);

  if (!existsSync(workspacePath)) {
    return jsonResponse({ success: false, error: 'Workspace not found' }, { status: 404 });
  }

  const { refreshSettingsCopies } = await import('../workspace-manager/settings-copies.js');

  const project = issueProjectConfig(id) ?? { path: requireIssueProjectPath(id) };
  const { written, removed, kept, errors } = await refreshSettingsCopies(workspacePath, project);
  return jsonResponse({ success: errors.length === 0, copied: written, removed, kept, errors });
}
