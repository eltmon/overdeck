import { exec } from 'node:child_process';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { Effect, Stream } from 'effect';
import { HttpServerResponse } from 'effect/unstable/http';

import { jsonResponse } from '../../dashboard/server/http-helpers.js';
import { getSharedIssueService } from '../../dashboard/server/services/issue-service-singleton.js';
import { getGitHubConfig, getRallyConfig } from '../../dashboard/server/services/tracker-config.js';
import { saveAgentStateAndEmitEvent, saveAgentStateAndEmitEventProgram } from '../../dashboard/server/services/agent-projection.js';
import { extractTeamPrefix, findProjectByTeam, resolveProjectFromIssueSync } from '../projects.js';
import { resolveGitHubIssue, resolveGitHubPullRequestRepo, resolveTrackerType } from '../tracker-utils.js';
import { withGitHubEvent } from '../github-quota/event.js';
import { ticketStatusKeptReason, trackerOwnsStatus } from '../tracker/status-owner.js';
import { getAgentState } from '../agents.js';
import { extractPrefix } from '../issue-id.js';
import { reopenWorkspaceState } from '../reopen.js';
import { removeCompletionMarker } from './workspace-hygiene.js';
import { runGh } from '../github-quota/run-gh.js';
import { ownRepositoryRows } from '../pr-head-repository.js';

const execAsync = promisify(exec);

function isGitHubIssue(issueId: string): {
  isGitHub: boolean;
  owner?: string;
  repo?: string;
  number?: number;
} {
  const resolved = resolveGitHubIssue(issueId);
  if (resolved.isGitHub) {
    return { isGitHub: true, owner: resolved.owner, repo: resolved.repo, number: resolved.number };
  }
  return { isGitHub: false };
}

function getProjectPath(linearProjectId?: string, issuePrefix?: string): string {
  if (issuePrefix) {
    const issueId = `${issuePrefix}-1`;
    const resolved = resolveProjectFromIssueSync(issueId);
    if (resolved) return resolved.projectPath;
  }
  if (issuePrefix) {
    const config = getGitHubConfig();
    if (config) {
      for (const { owner, repo, prefix } of config.repos) {
        const repoPrefix = prefix || repo.toUpperCase().replace(/-CLI$/, '').replace(/-/g, '');
        if (repoPrefix.toUpperCase() === issuePrefix.toUpperCase()) {
          const possiblePaths = [
            join(homedir(), 'Projects', repo),
            join(homedir(), 'Projects', repo.replace(/-cli$/, '')),
            join(homedir(), 'Projects', owner, repo),
          ];
          for (const path of possiblePaths) {
            if (existsSync(path)) return path;
          }
        }
      }
    }
  }
  return join(homedir(), 'Projects');
}

function getIssueDataService() {
  return getSharedIssueService();
}

export function closeIssuePullRequest(issueId: string, reason = 'Canceled via Overdeck'): Promise<string[]> {
  return withGitHubEvent('issue-write', issueId.toUpperCase(), () => closePullRequest(issueId, reason));
}

async function closePullRequest(issueId: string, reason: string): Promise<string[]> {
  // PAN-7293: the repository of the pull requests, also when the tickets are in Jira, Linear or Rally.
  const prRepo = resolveGitHubPullRequestRepo(issueId);
  if (!prRepo) {
    return ['No GitHub PR to close'];
  }
  const repoArg = `${prRepo.owner}/${prRepo.repo}`;

  const branchName = `feature/${issueId.toLowerCase()}`;
  try {
    const { stdout: prListRaw } = await runGh(
      [
        'pr', 'list',
        '--repo', repoArg,
        '--head', branchName,
        '--state', 'open',
        '--json', 'number,isCrossRepository',
        '--limit', '100',
      ],
      { caller: 'lifecycle', timeout: 15000 },
    );
    // PAN-6285: a fork's PR on the same branch name is not this issue's to close.
    const [own] = ownRepositoryRows(JSON.parse(prListRaw.trim() || '[]') as Array<{ number: number; isCrossRepository?: boolean }>);
    if (!own) {
      return ['No open PR found for branch'];
    }
    const prNumber = String(own.number);

    await runGh(
      [
        'pr', 'close', prNumber,
        '--repo', repoArg,
        '--comment', reason,
      ],
      { caller: 'lifecycle', timeout: 15000 },
    );
    return [`Closed PR #${prNumber} on ${repoArg}`];
  } catch (err: any) {
    return [`PR close warning: ${err.message}`];
  }
}

/** Reopen the closed, unmerged PR of the feature branch, if there is one. */
export function reopenIssuePullRequest(id: string): Promise<void> {
  return withGitHubEvent('issue-write', id.toUpperCase(), () => reopenPullRequest(id));
}

async function reopenPullRequest(id: string): Promise<void> {
  // PAN-5153: name the issue's own repository, never the cwd's.
  const prRepo = resolveGitHubPullRequestRepo(id);
  if (!prRepo) return;
  const repoArg = `${prRepo.owner}/${prRepo.repo}`;
  try {
    const { stdout } = await runGh(
      ['pr', 'list', '--repo', repoArg, '--head', `feature/${id.toLowerCase()}`, '--state', 'closed', '--json', 'number,mergedAt,isCrossRepository', '--limit', '100'],
      { caller: 'lifecycle', timeout: 15000 }
    );
    const prs = ownRepositoryRows(JSON.parse(stdout.trim() || '[]') as Array<{ number: number; mergedAt?: string | null; isCrossRepository?: boolean }>);
    if (prs.length > 0 && !prs[0].mergedAt) {
      await runGh(['pr', 'reopen', String(prs[0].number), '--repo', repoArg], { caller: 'lifecycle', timeout: 15000 });
      console.log(`[reopen] Reopened PR #${prs[0].number} for ${id}`);
    }
  } catch (err: any) {
    console.warn(`[reopen] Could not reopen PR for ${id}: ${err.message}`);
  }
}

/** The dashboard's issue source, falling back to a `tracker: jira` project for uncached Jira issues (PAN-5152). */
function issueSourceFor(issueDataService: { getIssueSource(id: string): string | null }, id: string): string | null {
  return issueDataService.getIssueSource(id) ?? (resolveTrackerType(id) === 'jira' ? 'jira' : null);
}

function buildLifecycleContext(id: string, issueSource: string | undefined) {
  const issuePrefix = extractTeamPrefix(id);
  const projectPath = getProjectPath(undefined, issuePrefix ?? undefined);
  const projectConfig = issuePrefix ? findProjectByTeam(issuePrefix) : null;
  const githubCheck = isGitHubIssue(id);

  const ctx: any = {
    issueId: id,
    projectPath,
    projectName: projectConfig?.name || '',
    ...(githubCheck.isGitHub && githubCheck.owner && githubCheck.repo && githubCheck.number
      ? { github: { owner: githubCheck.owner, repo: githubCheck.repo, number: githubCheck.number } }
      : {}),
  };

  if (issueSource === 'rally') {
    const rallyConfig = getRallyConfig();
    if (rallyConfig) {
      ctx.rally = {
        apiKey: rallyConfig.apiKey,
        server: rallyConfig.server,
        workspace: rallyConfig.workspace,
        project: rallyConfig.project,
      };
    }
  }

  return { ctx, projectConfig, githubCheck };
}

export function isOrphanedIssue(issue: { status?: string; state?: string; rawTrackerState?: string; completedAt?: string | null }): boolean {
  const status = issue.status?.toLowerCase() ?? '';
  const state = issue.state?.toLowerCase() ?? '';
  const rawTrackerState = issue.rawTrackerState?.toLowerCase() ?? '';
  return Boolean(
    issue.completedAt
    || status.includes('closed')
    || status.includes('done')
    || status.includes('completed')
    || state.includes('closed')
    || state.includes('done')
    || state.includes('completed')
    || rawTrackerState.includes('closed')
    || rawTrackerState.includes('done')
    || rawTrackerState.includes('completed'),
  );
}

export function getIssueForCleanup(issueId: string) {
  const issueDataService = getIssueDataService();
  return issueDataService.getIssues({ includeCompleted: true }).find((issue: any) => {
    const identifier = typeof issue?.identifier === 'string' ? issue.identifier : '';
    return identifier.toUpperCase() === issueId.toUpperCase();
  }) as {
    status?: string;
    state?: string;
    rawTrackerState?: string;
    completedAt?: string | null;
  } | undefined;
}

/**
 * Move an issue's xBRIEF spec to cancelled/cancelled inside its base
 * workspace, or skip when that workspace is gone (PAN-4225). Never falls
 * back to the primary checkout — `planHome` must be resolved by the caller
 * BEFORE any step that might delete the workspace.
 */
export async function transitionCancelledSpec(issueId: string, planHome: string | null): Promise<string> {
  if (!planHome || !existsSync(planHome)) {
    return 'xBRIEF cancel transition skipped: no workspace';
  }
  try {
    const { transitionIssueXBrief } = await import('../xbrief/lifecycle-io.js');
    const tx = await transitionIssueXBrief(planHome, issueId, 'cancelled', 'cancelled');
    return tx.moved ? `xBRIEF moved ${tx.fromDir} → cancelled` : 'xBRIEF already cancelled';
  } catch (err: any) {
    return `xBRIEF cancel transition failed (non-fatal): ${err?.message ?? err}`;
  }
}

export async function runDestructiveIssueLifecycle(
  id: string,
  mode: 'reset' | 'cancel',
  opts: { deleteWorkspace?: boolean; onProgress?: (data: Record<string, unknown>) => void } = {},
): Promise<{ success: boolean; cleanupLog: string[]; error?: string }> {
  const cleanupLog: string[] = [];
  const issueDataService = getIssueDataService();
  const issueSource = issueDataService.getIssueSource(id);
  const { ctx, projectConfig } = buildLifecycleContext(id, issueSource ?? undefined);
  const deleteWorkspace = opts.deleteWorkspace ?? true;

  // Resolve the base workspace BEFORE the reset/cancel workflow runs below —
  // that workflow may delete the workspace, and resolution afterward would
  // always see it as gone.
  let cancelPlanHome: string | null = null;
  if (mode === 'cancel') {
    const { resolveIssueWorkspacePlanHome } = await import('../xbrief/lifecycle-io.js');
    cancelPlanHome = resolveIssueWorkspacePlanHome(ctx.projectPath, id);
  }

  cleanupLog.push(...await closeIssuePullRequest(
    id,
    mode === 'cancel' ? 'Canceled via Overdeck' : 'Reset to Todo via Overdeck',
  ));

  const { resetToTodo, cancelIssueWorkflow } = await import('../lifecycle/index.js');
  const workflow = mode === 'cancel' ? cancelIssueWorkflow : resetToTodo;
  const result = await Effect.runPromise(workflow(ctx, {
    deleteWorkspace,
    deleteBranches: deleteWorkspace,
    resetIssue: true,
    workspaceConfig: projectConfig?.workspace,
    projectName: projectConfig?.name || '',
    onProgress: opts.onProgress ? (event) => opts.onProgress?.({ type: 'progress', ...event }) : undefined,
  }));

  cleanupLog.push(...result.steps.flatMap((step: any) => step.details || [step.error].filter(Boolean)));

  if (mode === 'cancel') {
    cleanupLog.push(await transitionCancelledSpec(id, cancelPlanHome));
  }

  // Kill canonical reviewer/synthesis tmux sessions (PAN-915). They persist
  // across review rounds to preserve context, so reset/cancel/deep-wipe is the
  // right place to tear them down — the issue is going back to Todo or being
  // canceled outright.
  try {
    const { killAllReviewerSessions } = await import('../cloister/review-agent.js');
    const { resolveProjectFromIssueSync } = await import('../projects.js');
    const resolved = resolveProjectFromIssueSync(id);
    const projectKey = resolved?.projectKey;
    if (projectKey) {
      const { killed } = await killAllReviewerSessions(projectKey, id.toUpperCase());
      if (killed.length > 0) {
        cleanupLog.push(`Killed ${killed.length} reviewer session(s)`);
      }
    }
  } catch (err) {
    cleanupLog.push(`Reviewer session cleanup failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
  }

  try {
    const { resetPostMergeState } = await import('../cloister/merge-agent.js');
    resetPostMergeState(id);
    resetPostMergeState(id.toUpperCase());
    cleanupLog.push('Cleared merge state');
  } catch { /* non-fatal */ }

  const issueDataServiceAfter = getIssueDataService();
  issueDataServiceAfter.invalidateTracker('github', { issueId: id }).catch(() => {});
  issueDataServiceAfter.invalidateTracker('linear', { issueId: id }).catch(() => {});
  issueDataServiceAfter.invalidateTracker('rally', { issueId: id }).catch(() => {});
  issueDataServiceAfter.invalidateTracker('jira', { issueId: id }).catch(() => {});

  return {
    success: result.success,
    cleanupLog,
    error: result.success ? undefined : result.steps.find((s: any) => !s.success && !s.skipped)?.error,
  };
}

export function closeIssueTransition(options: {
  issueId: string;
  body: any;
  eventStore: any;
}) {
  return Effect.gen(function* () {
    const { issueId, body, eventStore } = options;
    const { reason } = body as any;
    const issuePrefix = extractPrefix(issueId) ?? issueId.split('-')[0];
    const projectPath = getProjectPath(undefined, issuePrefix);

    const { close: closeWorkflow } = yield* Effect.promise(() => import('../lifecycle/index.js'));
    const githubCheck = isGitHubIssue(issueId);

    const issueDataService = getIssueDataService();
    const issueSource = issueSourceFor(issueDataService, issueId);

    const ctx: any = {
      issueId,
      projectPath,
      ...(githubCheck.isGitHub && githubCheck.owner && githubCheck.repo && githubCheck.number
        ? { github: { owner: githubCheck.owner, repo: githubCheck.repo, number: githubCheck.number } }
        : {}),
    };

    if (issueSource === 'rally') {
      const rallyConfig = getRallyConfig();
      if (rallyConfig) {
        ctx.rally = {
          apiKey: rallyConfig.apiKey,
          server: rallyConfig.server,
          workspace: rallyConfig.workspace,
          project: rallyConfig.project,
        };
      }
    }

    const result = yield* closeWorkflow(ctx, { reason });

    if (githubCheck.isGitHub) {
      execAsync('pan sync', { encoding: 'utf-8', timeout: 30000 }).catch(() => {});
    }

    // Invalidate tracker caches (fire and forget)
    if (githubCheck.isGitHub) {
      issueDataService.invalidateTracker('github', { issueId }).catch(() => {});
    } else if (issueSource === 'rally') {
      issueDataService.invalidateTracker('rally', { issueId }).catch(() => {});
    } else if (issueSource === 'jira') {
      issueDataService.invalidateTracker('jira', { issueId }).catch(() => {});
    } else {
      issueDataService.invalidateTracker('linear', { issueId }).catch(() => {});
    }

    if (result.success) {
      yield* eventStore.append({
        type: 'issues.updated',
        timestamp: new Date().toISOString(),
        payload: { issueId },
      });
    }

    return jsonResponse({
      success: result.success,
      message: result.success
        ? `Closed ${issueId}${reason ? ': ' + reason : ''}`
        : `Close failed for ${issueId}`,
      steps: result.steps,
    });
  });
}

export function abortIssueTransition(options: {
  id: string;
  eventStore: any;
}) {
  return Effect.gen(function* () {
    const { id, eventStore } = options;

    // PAN-1908: capture agent state before destruction so the stopped event can
    // be projected through the transactional boundary after the reset succeeds.
    const workAgentId = `agent-${id.toLowerCase()}`;
    const planningAgentId = `planning-${id.toLowerCase()}`;
    const workAgentStateBeforeAbort = getAgentState(workAgentId);

    const result = yield* Effect.promise(() => withGitHubEvent('issue-write', id.toUpperCase(), () => runDestructiveIssueLifecycle(id, 'reset', { deleteWorkspace: true })));

    if (result.success) {
      // PAN-1908: write-through projection for the real work agent.
      if (workAgentStateBeforeAbort) {
        yield* saveAgentStateAndEmitEventProgram(workAgentStateBeforeAbort, {
          type: 'agent.stopped',
          timestamp: new Date().toISOString(),
          payload: { agentId: workAgentId, issueId: workAgentStateBeforeAbort.issueId },
        }).pipe(Effect.catch(() => Effect.void));
      }
      // Planning sessions are not agents in the runtime registry; keep raw emit.
      yield* eventStore.append({
        type: 'agent.stopped',
        timestamp: new Date().toISOString(),
        payload: { agentId: planningAgentId },
      } as any).pipe(Effect.catch(() => Effect.void));
      yield* eventStore.append({
        type: 'issue.statusChanged',
        timestamp: new Date().toISOString(),
        payload: { issueId: id, status: 'Todo', canonicalStatus: 'todo' },
      });
      yield* eventStore.append({
        type: 'workspace.destroyed',
        timestamp: new Date().toISOString(),
        payload: { issueId: id },
      });
      try { getIssueDataService().patchIssue(id, { status: 'Todo', canonicalStatus: 'todo' }); } catch { /* non-fatal */ }
    }

    const responseBody = {
      success: result.success,
      message: result.success ? `Reset ${id} to Todo` : `Reset completed with errors for ${id}`,
      cleanupLog: result.cleanupLog,
      error: result.error,
    };
    return result.success
      ? jsonResponse(responseBody)
      : jsonResponse(responseBody, { status: 500 });
  });
}

export function resetIssueTransition(options: {
  id: string;
  body: any;
  eventStore: any;
}) {
  return Effect.gen(function* () {
    const { id, body, eventStore } = options;
    const { deleteWorkspace = true } = body as any || {};

    // PAN-1908: capture agent state before destruction so the stopped event can
    // be projected through the transactional boundary after the reset succeeds.
    const workAgentId = `agent-${id.toLowerCase()}`;
    const planningAgentId = `planning-${id.toLowerCase()}`;
    const workAgentStateBeforeReset = getAgentState(workAgentId);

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
          // PAN-1908: write-through projection for the real work agent.
          if (workAgentStateBeforeReset) {
            try {
              saveAgentStateAndEmitEvent(workAgentStateBeforeReset, {
                type: 'agent.stopped',
                timestamp: new Date().toISOString(),
                payload: { agentId: workAgentId, issueId: workAgentStateBeforeReset.issueId },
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
  });
}

export function cancelIssueTransition(options: {
  id: string;
  body: any;
  eventStore: any;
}) {
  return Effect.gen(function* () {
    const { id, body, eventStore } = options;
    const { wipeWorkspace = true } = body as any;
    const result = yield* Effect.promise(() => withGitHubEvent('issue-write', id.toUpperCase(), () => runDestructiveIssueLifecycle(id, 'cancel', { deleteWorkspace: wipeWorkspace })));

    if (result.success) {
      yield* eventStore.append({
        type: 'issue.statusChanged',
        timestamp: new Date().toISOString(),
        payload: { issueId: id, status: 'Canceled', canonicalStatus: 'canceled' },
      });
      try { getIssueDataService().patchIssue(id, { status: 'Canceled', canonicalStatus: 'canceled' }); } catch { /* non-fatal */ }
    }

    const responseBody = {
      success: result.success,
      message: result.success ? `Canceled ${id}` : `Cancel completed with errors for ${id}`,
      cleanupLog: result.cleanupLog,
      error: result.error,
    };
    return result.success
      ? jsonResponse(responseBody)
      : jsonResponse(responseBody, { status: 500 });
  });
}

export function reopenIssueTransition(options: {
  id: string;
  body: any;
  lifecycle: any;
  linear: any;
  eventStore: any;
}) {
  return Effect.gen(function* () {
    const { id, body, lifecycle, linear, eventStore } = options;
    const { reason: _reason } = body as any || {};
    void _reason;
    const githubCheck = isGitHubIssue(id);

    const issueDataService = getIssueDataService();
    const issueSource = issueSourceFor(issueDataService, id);

    // PAN-3917: "already merged" is the pull request's own state, not a stored copy.
    const mergedPr = yield* Effect.promise(async () => {
      try {
        const { fetchIssuePullRequest } = await import('./pull-requests.js');
        return Boolean((await fetchIssuePullRequest(id)).pr?.mergedAt);
      } catch {
        return false;
      }
    });
    const reopenToVerifying = mergedPr;
    // PAN-5152: a reopened Jira issue goes back to To Do (or Verifying on Main
    // after a merge). The lifecycle's Jira branch maps 'open' to To Do, so the
    // cache patch, the transitioned event and the canonical status all agree.
    const reopenJiraToTodo = issueSource === 'jira' && !reopenToVerifying;
    const targetState = reopenToVerifying ? 'verifying_on_main' : reopenJiraToTodo ? 'open' : 'in_progress';
    const targetCanonicalStatus = reopenJiraToTodo ? 'todo' : targetState;

    let newState = reopenToVerifying ? 'Verifying on Main' : 'In Progress';
    let issueIdentifier = id;

    // PAN-7108/PAN-6979: decided once, before the lifecycle runs, by the one rule (trackerOwnsStatus)
    // that covers both a per-project status_owner: tracker setting and a ticket gathered from
    // existing PRs, so neither the cache nor the answer may claim a tracker move.
    const trackerKept = trackerOwnsStatus(id);
    yield* lifecycle.transitionTo(id, targetState).pipe(Effect.catch(() => Effect.void));

    if (issueSource === 'jira') {
      issueDataService.invalidateTracker('jira', { issueId: id }).catch(() => {});
      if (!reopenToVerifying) newState = 'To Do';

    } else if (issueSource === 'rally') {
      issueDataService.invalidateTracker('rally', { issueId: id }).catch(() => {});
      if (!reopenToVerifying) newState = 'Open';

    } else if (githubCheck.isGitHub) {
      if (!reopenToVerifying) {
        yield* lifecycle.removeLabel(id, 'done').pipe(Effect.catch(() => Effect.void));
        yield* lifecycle.removeLabel(id, 'needs-close-out').pipe(Effect.catch(() => Effect.void));
        yield* lifecycle.removeLabel(id, 'merged').pipe(Effect.catch(() => Effect.void));
      }

      issueDataService.invalidateTracker('github', { issueId: id }).catch(() => {});
      if (!reopenToVerifying) newState = 'In Progress';

    } else {
      const updatedIssue = yield* linear.getIssue(id).pipe(Effect.catch(() => Effect.succeed(null)));
      issueIdentifier = updatedIssue?.identifier ?? id;
      if (!reopenToVerifying) newState = updatedIssue?.state.name ?? 'In Progress';
      issueDataService.invalidateTracker('linear', { issueId: id }).catch(() => {});
    }

    yield* Effect.promise(() => reopenIssuePullRequest(id));

    // Reset specialist pipeline state, post-merge state, and agent markers (all non-fatal)
    yield* Effect.promise(async () => {
      // Reset specialist pipeline state, remove from queues, and update continue file
      // via reopenWorkspaceState (shared logic with `pan reopen` CLI command)
      try {
        const teamPrefix = extractTeamPrefix(id);
        const projectConfig = teamPrefix ? findProjectByTeam(teamPrefix) : null;
        const projectPath = projectConfig?.path || '';
        const workspacePath = projectPath
          ? join(projectPath, 'workspaces', `feature-${id.toLowerCase()}`)
          : '';
        if (workspacePath) {
          await reopenWorkspaceState(id.toUpperCase(), workspacePath, { reason: (body as any)?.reason });
        }
      } catch { /* non-fatal */ }

      // Reset post-merge state
      try {
        const { resetPostMergeState } = await import('../cloister/merge-agent.js');
        resetPostMergeState(id);
        resetPostMergeState(id.toUpperCase());
      } catch { /* non-fatal */ }

      // Clear agent completion markers so Deacon doesn't re-dispatch to specialists
      try {
        const agentDir = join(homedir(), '.overdeck', 'agents', `agent-${id.toLowerCase()}`);
        for (const marker of ['completed', 'completed.processed']) {
          const markerPath = join(agentDir, marker);
          await removeCompletionMarker(markerPath);
          if (!existsSync(markerPath)) console.log(`[reopen] Cleared ${marker} marker for ${id}`);
        }
      } catch { /* non-fatal */ }
    });

    yield* eventStore.append({
      type: 'issue.statusChanged',
      timestamp: new Date().toISOString(),
      payload: { issueId: issueIdentifier, ...(trackerKept ? {} : { status: newState }), canonicalStatus: targetCanonicalStatus },
    });
    // The tracker's own status name is not touched for a kept ticket: the page shows it as the tracker's status.
    try { getIssueDataService().patchIssue(issueIdentifier, trackerKept ? { canonicalStatus: targetCanonicalStatus } : { status: newState, canonicalStatus: targetCanonicalStatus }); } catch { /* non-fatal */ }

    return jsonResponse({
      success: true,
      message: trackerKept
        ? `Issue ${id} reopened in Overdeck. ${ticketStatusKeptReason(issueIdentifier)}.`
        : `Issue ${id} reopened and moved to ${newState}`,
      trackerStatusKept: trackerKept,
      issueId: issueIdentifier,
      newState,
      resetSummary: null,
      agentRunning: false,
      nextStep: `Start an agent: pan start ${id}`,
    });
  });
}

export function moveIssueStatus(options: {
  id: string;
  body: any;
  eventStore: any;
  lifecycle: any;
}) {
  return Effect.gen(function* () {
    const { id, body, eventStore, lifecycle } = options;
    const { targetStatus, syncToTracker = false } = body as any || {};

    const validStatuses = ['backlog', 'todo', 'in_progress', 'in_review', 'done'];
    if (!targetStatus || !validStatuses.includes(targetStatus)) {
      return jsonResponse(
        { error: `Invalid targetStatus. Must be one of: ${validStatuses.join(', ')}` },
        { status: 400 },
      );
    }

    const { updateShadowState, ShadowStateError } = yield* Effect.promise(() => import('../shadow-state.js'));

    const canonicalToIssueState: Record<string, 'open' | 'in_progress' | 'closed'> = {
      backlog: 'open', todo: 'open', in_progress: 'in_progress', in_review: 'in_progress', done: 'closed',
    };
    const issueState = canonicalToIssueState[targetStatus];

    const shadowResult = yield* Effect.tryPromise({
      try: () => updateShadowState(id, issueState, 'dashboard-drag-drop', targetStatus),
      catch: (cause) =>
        new ShadowStateError({
          operation: 'updateShadowState',
          issueId: id,
          message: cause instanceof Error ? cause.message : String(cause),
          cause,
        }),
    });

    const issueDataService = getIssueDataService();
    // Refresh the in-memory shadow-state cache so subsequent getIssues() calls
    // see this drag-drop change without hitting the disk.
    yield* Effect.promise(() => issueDataService.refreshShadowStatesCache());
    const issueSource = issueSourceFor(issueDataService, id);
    const githubCheck = isGitHubIssue(id);

    if (syncToTracker) {
      // Map canonical status to IssueState for the lifecycle service
      const canonicalToLifecycleState: Record<string, 'open' | 'in_progress' | 'in_review' | 'closed'> = {
        backlog: 'open', todo: 'open', in_progress: 'in_progress', in_review: 'in_review', done: 'closed',
      };
      const lifecycleState = canonicalToLifecycleState[targetStatus];

      if (lifecycleState) {
        yield* lifecycle.transitionTo(id, lifecycleState).pipe(
          Effect.catch((err) =>
            Effect.sync(() => console.error(`Tracker sync failed for ${id}:`, String(err))),
          ),
        );
      }
    }

    // Invalidate tracker caches
    if (githubCheck.isGitHub) {
      issueDataService.invalidateTracker('github', { issueId: id }).catch(() => {});
    } else if (issueSource === 'rally') {
      issueDataService.invalidateTracker('rally', { issueId: id }).catch(() => {});
    } else if (issueSource === 'jira') {
      issueDataService.invalidateTracker('jira', { issueId: id }).catch(() => {});
    } else {
      issueDataService.invalidateTracker('linear', { issueId: id }).catch(() => {});
    }

    const canonicalToDisplay: Record<string, string> = {
      backlog: 'Backlog', todo: 'Todo', in_progress: 'In Progress',
      in_review: 'In Review', done: 'Done',
    };

    const displayStatus = canonicalToDisplay[targetStatus] || targetStatus;
    yield* eventStore.append({
      type: 'issue.statusChanged',
      timestamp: new Date().toISOString(),
      payload: { issueId: id, status: displayStatus, canonicalStatus: targetStatus },
    });

    try { issueDataService.patchIssue(id, { status: displayStatus, canonicalStatus: targetStatus }); } catch { /* non-fatal */ }

    const kept = syncToTracker && trackerOwnsStatus(id);
    return jsonResponse({
      success: true,
      message: kept
        ? `Issue ${id} moved to ${targetStatus} in Overdeck; its ticket status was left to the tracker`
        : `Issue ${id} moved to ${targetStatus}`,
      issueId: id,
      newStatus: targetStatus,
      syncToTracker: kept ? false : syncToTracker,
      shadowState: shadowResult,
    });
  });
}
