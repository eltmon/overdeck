import { Effect } from 'effect';

import { jsonResponse } from '../../dashboard/server/http-helpers.js';
import type { IssueDataService } from '../../dashboard/server/services/issue-data-service.js';
import { getSharedIssueService } from '../../dashboard/server/services/issue-service-singleton.js';
import { EventStoreService } from '../../dashboard/server/services/domain-services.js';
import { getRallyConfig } from '../../dashboard/server/services/tracker-config.js';
import type { LifecycleContext, StepResult, WorkflowResult } from '../lifecycle/types.js';
import type { DodRowId } from '../lifecycle/dod.js';
import { getAgentState, normalizeAgentId } from '../agents.js';
import { resolveProjectFromIssueSync } from '../projects.js';
import { resolveGitHubIssue, resolveTrackerType } from '../tracker-utils.js';
import { isAlive, isConfirmedDead } from '../agents/liveness.js';
import { resolveIssueProjectPath } from './issue-reads.js';
import { withGitHubEvent } from '../github-quota/event.js';
import { isRallyId } from '../issue-id-pattern.js';

function getIssueDataService(): IssueDataService {
  return getSharedIssueService();
}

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

function buildCloseOutContext(id: string): LifecycleContext | null {
  const resolvedProject = resolveProjectFromIssueSync(id);
  if (!resolvedProject) return null;

  const githubCheck = isGitHubIssue(id);
  return {
    issueId: id,
    projectPath: resolvedProject.projectPath,
    projectName: resolvedProject.projectName,
    ...(githubCheck.isGitHub && githubCheck.owner && githubCheck.repo && githubCheck.number
      ? { github: { owner: githubCheck.owner, repo: githubCheck.repo, number: githubCheck.number } }
      : {}),
  };
}

/** The merged PR URL for a Jira issue, linked and quoted at close-out (PAN-5152, D-9). */
async function mergedJiraPullRequestUrl(issueId: string): Promise<string | undefined> {
  if (resolveTrackerType(issueId) !== 'jira') return undefined;
  try {
    const { fetchIssuePullRequest } = await import('./pull-requests.js');
    const { pr } = await fetchIssuePullRequest(issueId);
    return pr?.mergedAt ? pr.url : undefined;
  } catch {
    return undefined; // Forge unreachable: close-out still runs, the comment omits the URL.
  }
}

function closeOutFailureResponse(result: WorkflowResult) {
  const failedStep = result.steps.find((s: StepResult) => !s.success && !s.skipped);
  return jsonResponse({
    ...result,
    error: failedStep?.error ?? 'Close-out workflow failed',
    failedStep,
  }, { status: 422 });
}

const CLOSED_OUT_CACHE_WORKFLOW_LABELS = new Set([
  'in-review',
  'in-progress',
  'needs-close-out',
  'verifying-on-main',
]);

function buildClosedOutCacheLabels(labels: string[]): string[] {
  return [
    ...labels.filter((label) => {
      const normalized = label.toLowerCase();
      return normalized !== 'closed-out' && !CLOSED_OUT_CACHE_WORKFLOW_LABELS.has(normalized);
    }),
    'closed-out',
  ];
}

function sanitizeCloseOutError(error: unknown): string {
  console.error('Close-out route failed:', error);
  return 'Internal server error';
}

function getCachedIssueForCloseOut(issueDataService: IssueDataService, issueId: string): any | undefined {
  return issueDataService.getIssues().find(
    (issue: any) => String(issue.identifier ?? issue.id ?? '').toUpperCase() === issueId.toUpperCase(),
  );
}

/**
 * PAN-6929: the row `patchIssue` is about to write. The default view leaves out
 * backlog and canceled rows, so reading it there lost their completedAt and labels.
 */
function getCachedRowForCloseOutPatch(issueDataService: IssueDataService, issueId: string): any | undefined {
  return issueDataService.getIssues({ cycle: 'all' }).find(
    (issue: any) => (issue.identifier || '').toUpperCase() === issueId.toUpperCase(),
  );
}

function isCachedIssueClosedOut(issue: any | undefined): boolean {
  return Array.isArray(issue?.labels)
    && issue.labels.some((label: unknown) => String(label).toLowerCase() === 'closed-out');
}

function closeOutAlreadyCompletedResult(issueId: string): WorkflowResult {
  return {
    workflow: 'close-out',
    issueId,
    success: true,
    steps: [{ step: 'close-out:idempotent', success: true, skipped: true, details: ['Issue already closed out'] }],
    duration: 0,
  };
}

export function closeOutIssue(id: string, opts: { acceptedRows?: DodRowId[]; acceptedBy?: string } = {}) {
  return Effect.gen(function* () {
    const ctx = buildCloseOutContext(id);
    if (!ctx) {
      return jsonResponse({ error: `Could not resolve project for ${id}` }, { status: 404 });
    }

    const eventStore = yield* EventStoreService;
    const issueDataService = getIssueDataService();
    if (isCachedIssueClosedOut(getCachedIssueForCloseOut(issueDataService, id))) {
      return jsonResponse(closeOutAlreadyCompletedResult(id));
    }
    const issueSource = issueDataService.getIssueSource(id);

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
    const jiraPrUrl = yield* Effect.promise(() => mergedJiraPullRequestUrl(id));
    if (jiraPrUrl) ctx.prUrl = jiraPrUrl;

    const closeOutResult = yield* Effect.promise(async () => {
      try {
        const { closeOut } = await import('../lifecycle/index.js');
        // PAN-1249: closeOut returns Effect<WorkflowResult>; bridge to Promise.
        const result = await withGitHubEvent('close-out', id.toUpperCase(), () => Effect.runPromise(closeOut(ctx, {
          dodAcceptedRows: opts.acceptedRows,
          dodAcceptedBy: opts.acceptedBy ?? 'dashboard-operator',
        })));
        return { ok: true as const, result };
      } catch (error) {
        return { ok: false as const, error };
      }
    });

    if (!closeOutResult.ok) {
      return jsonResponse({ error: sanitizeCloseOutError(closeOutResult.error) }, { status: 500 });
    }

    const result = closeOutResult.result;
    if (!result.success) {
      return closeOutFailureResponse(result);
    }

    let newLabels: string[] = ['closed-out'];
    try {
      const cachedIssue = getCachedRowForCloseOutPatch(issueDataService, id);
      const currentLabels: string[] = cachedIssue?.labels || [];
      newLabels = buildClosedOutCacheLabels(currentLabels);
      issueDataService.patchIssue(id, {
        status: 'Done',
        state: 'done',
        canonicalStatus: 'done',
        targetCanonicalState: 'done',
        // PAN-6926: an epic counts a child as open until its row has completedAt.
        completedAt: cachedIssue?.completedAt ?? new Date().toISOString(),
        labels: newLabels,
      });
    } catch { /* non-fatal */ }

    yield* eventStore.append({
      type: 'issue.statusChanged',
      timestamp: new Date().toISOString(),
      payload: { issueId: id, status: 'Done', state: 'done', canonicalStatus: 'done', labels: newLabels },
    });

    issueDataService.invalidateTracker('github', { issueId: id }).catch(() => {});
    issueDataService.invalidateTracker('linear', { issueId: id }).catch(() => {});
    issueDataService.invalidateTracker('rally', { issueId: id }).catch(() => {});
    issueDataService.invalidateTracker('jira', { issueId: id }).catch(() => {});

    return jsonResponse(result);
  });
}

const MAX_BULK_CLOSE_OUT = 50;

const VALID_TMUX_NAME_RE = /^[a-zA-Z0-9._-]+$/;

/** Normalize an issue ID to a planning session name, mirroring normalizeAgentId logic. */
function normalizePlanningId(issueId: string): string {
  if (issueId.startsWith('planning-')) return issueId;
  return `planning-${issueId.toLowerCase()}`;
}

function isInactiveAgentStatus(status: string | undefined): boolean {
  return status === 'dead' || status === 'stopped' || status === 'failed';
}

function isPausedMergedAgentSafe(agentState: { paused?: boolean } | null | undefined, allowPausedMerged: boolean): boolean {
  return allowPausedMerged && agentState?.paused === true;
}

async function hasActiveAgentForIssue(issueId: string, allowPausedMerged = false): Promise<boolean> {
  const agentId = normalizeAgentId(issueId);
  const planningId = normalizePlanningId(issueId);

  return Effect.runPromise(Effect.gen(function* () {
    // Only query tmux for valid session names (GitHub IDs like owner/repo#123 produce invalid names)
    // PAN-5652: the liveness oracle (tmux has-session misses every Herdr agent).
    // A probe that cannot answer counts as active, so close-out waits.
    const live = (id: string) => Effect.promise(async () => !isConfirmedDead(await isAlive(id)));
    if (VALID_TMUX_NAME_RE.test(agentId) && (yield* live(agentId))) return true;
    if (VALID_TMUX_NAME_RE.test(planningId) && (yield* live(planningId))) return true;

    const agentState = getAgentState(agentId);
    if (agentState && !isInactiveAgentStatus(agentState.status) && !isPausedMergedAgentSafe(agentState, allowPausedMerged)) return true;

    const planningState = getAgentState(planningId);
    if (planningState && !isInactiveAgentStatus(planningState.status) && !isPausedMergedAgentSafe(planningState, allowPausedMerged)) return true;

    return false;
  }));
}

/** Validate issue ID format (PAN-123, TEAM-456, or GitHub owner/repo#number) */
function isValidIssueId(id: string): boolean {
  if (typeof id !== 'string') return false;
  // Linear-style: PREFIX-123, or a Rally id: US100
  if (isRallyId(id) || /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(id)) return true;
  // GitHub-style: owner/repo#number (alphanumeric, hyphens, underscores, periods only)
  if (/^[a-zA-Z0-9._-]+\/[a-zA-Z0-9._-]+#\d+$/.test(id)) return true;
  return false;
}

export function bulkCloseOut(body: Record<string, unknown>) {
  return Effect.gen(function* () {
    const rawIssueIds = Array.isArray(body.issueIds) ? body.issueIds : [];
    const issueIds = [...new Set(rawIssueIds.filter((id): id is string => typeof id === 'string' && id.trim().length > 0))];

    // Input validation
    if (issueIds.length === 0) {
      return jsonResponse({ error: 'issueIds array is required' }, { status: 400 });
    }
    if (issueIds.length > MAX_BULK_CLOSE_OUT) {
      return jsonResponse({ error: `Maximum ${MAX_BULK_CLOSE_OUT} issues allowed` }, { status: 400 });
    }

    const invalidIds = issueIds.filter(id => !isValidIssueId(id));
    if (invalidIds.length > 0) {
      return jsonResponse({ error: `Invalid issue ID format: ${invalidIds.join(', ')}` }, { status: 400 });
    }

    const eventStore = yield* EventStoreService;
    const { closeOut } = yield* Effect.promise(() => import('../lifecycle/index.js'));
    const issueDataService = getIssueDataService();

    // Pre-validate all issues: run agent checks in parallel, then build contexts.
    // CloseOut runs with bounded concurrency (max 3) to avoid unbounded
    // resource use while keeping git index-lock risk low for independent issues.
    type CloseOutTask = { id: string; ctx: LifecycleContext } | { id: string; skipped: true; error: string };
    const tasks: CloseOutTask[] = [];

    const agentChecks = yield* Effect.all(
      issueIds.map(id => Effect.promise(async () => {
        const cachedIssue = issueDataService.getIssues().find(
          (issue: any) => (issue.identifier || '').toUpperCase() === id.toUpperCase(),
        );
        // PAN-3917: the pull request owns "merged"; nothing mirrors it.
        let allowPausedMerged = false;
        let mergedPrUrl: string | undefined;
        try {
          const { fetchIssuePullRequest } = await import('./pull-requests.js');
          const { pr } = await fetchIssuePullRequest(id);
          allowPausedMerged = Boolean(pr?.mergedAt);
          if (pr?.mergedAt) mergedPrUrl = pr.url;
        } catch { /* forge unreachable — treat as not merged */ }
        void cachedIssue;
        const hasActiveAgent = await hasActiveAgentForIssue(id, allowPausedMerged);
        return { id, hasActiveAgent, mergedPrUrl };
      })),
      { concurrency: 10 },
    );

    for (const { id, hasActiveAgent, mergedPrUrl } of agentChecks) {
      if (hasActiveAgent) {
        tasks.push({ id, skipped: true, error: 'Skipped: active agent running' });
        continue;
      }

      const githubCheck = isGitHubIssue(id);
      const projectPath = resolveIssueProjectPath(id);
      if (!projectPath) {
        tasks.push({ id, skipped: true, error: `Could not resolve project path for ${id}` });
        continue;
      }

      const ctx: LifecycleContext = {
        issueId: id,
        projectPath,
        ...(githubCheck.isGitHub && githubCheck.owner && githubCheck.repo && githubCheck.number
          ? { github: { owner: githubCheck.owner, repo: githubCheck.repo, number: githubCheck.number } }
          : {}),
        ...(mergedPrUrl && resolveTrackerType(id) === 'jira' ? { prUrl: mergedPrUrl } : {}),
      };

      const issueSource = issueDataService.getIssueSource(id);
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

      tasks.push({ id, ctx });
    }

    const closeOutTasks = tasks
      .filter((t): t is { id: string; ctx: LifecycleContext } => !('skipped' in t))
      .map(({ id, ctx }) => Effect.promise(async () => {
        try {
          const closeResult = await withGitHubEvent('close-out', id.toUpperCase(), () => Effect.runPromise(closeOut(ctx)));
          return { id, closeResult };
        } catch (error) {
          const closeResult: WorkflowResult = {
            workflow: 'close-out',
            issueId: id,
            success: false,
            steps: [{
              step: 'close-out',
              success: false,
              skipped: false,
              error: error instanceof Error ? error.message : 'Unknown error',
            }],
            duration: 0,
          };
          return { id, closeResult };
        }
      }));

    const closeOutResults = yield* Effect.all(closeOutTasks, { concurrency: 3 });

    const results: Array<{ issueId: string; success: boolean; error?: string; skipped: boolean }> = [];
    for (const { id, closeResult } of closeOutResults) {
      if (closeResult.success) {
        let newLabels: string[] = ['closed-out'];
        try {
          const cachedIssue = getCachedRowForCloseOutPatch(issueDataService, id);
          const currentLabels: string[] = cachedIssue?.labels || [];
          newLabels = buildClosedOutCacheLabels(currentLabels);
          issueDataService.patchIssue(id, {
            status: 'Done',
            state: 'done',
            canonicalStatus: 'done',
            targetCanonicalState: 'done',
            // PAN-6926: an epic counts a child as open until its row has completedAt.
            completedAt: cachedIssue?.completedAt ?? new Date().toISOString(),
            labels: newLabels,
          });
        } catch (e) {
          console.error('Failed to patch issue status:', e);
        }
        yield* eventStore.append({
          type: 'issue.statusChanged',
          timestamp: new Date().toISOString(),
          payload: { issueId: id, status: 'Done', state: 'done', canonicalStatus: 'done', labels: newLabels },
        });
      }

      const failedStep = closeResult.steps.find((s: StepResult) => !s.success);
      results.push({
        issueId: id,
        success: closeResult.success,
        error: closeResult.success ? undefined : failedStep?.error,
        skipped: false,
      });
    }

    for (const task of tasks) {
      if ('skipped' in task) {
        results.push({ issueId: task.id, success: false, error: task.error, skipped: true });
      }
    }

    // Invalidate trackers once if any issue closed successfully
    const anySucceeded = results.some(r => r.success);
    if (anySucceeded) {
      issueDataService.invalidateTracker('github').catch((e: Error) => { console.error('Failed to invalidate github tracker:', e); });
      issueDataService.invalidateTracker('linear').catch((e: Error) => { console.error('Failed to invalidate linear tracker:', e); });
      issueDataService.invalidateTracker('jira').catch((e: Error) => { console.error('Failed to invalidate jira tracker:', e); });
    }

    return jsonResponse({ results });
  });
}
