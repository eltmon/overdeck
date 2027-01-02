import { jsonResponse } from "../http-helpers.js";
import { httpHandler } from './http-handler.js';
/**
 * Issues route module — Effect HttpRouter.Layer (PAN-428 B6)
 *
 * Implements all /api/issues/* endpoints from the Express server:
 *   GET  /api/issues
 *   POST /api/issues/:id/plan
 *   POST /api/issues/:issueId/close
 *   POST /api/issues/:id/start-planning
 *   POST /api/issues/:id/next-part
 *   POST /api/issues/:id/abort-planning
 *   POST /api/issues/:id/complete-planning
 *   POST /api/issues/:id/abort
 *   POST /api/issues/:id/reset
 *   POST /api/issues/:id/cancel
 *   POST /api/issues/:id/reopen
 *   POST /api/issues/:id/move-status
 *   POST /api/issues/:id/cleanup-workspace
 *   POST /api/issues/:id/deep-wipe
 *   POST /api/issues/:id/close-out
 *   GET  /api/issues/:id/prd
 *   GET  /api/issues/:id/tasks
 *   GET  /api/issues/:id/costs
 */

import { exec, execFile, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { copyFile, mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { spawnPlanningSession, type PlanningIssue } from '../../../lib/planning/spawn-planning-session.js';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { createInFlightGuard } from '../../../lib/cloister/in-flight-guard.js';

import { Duration, Effect, Layer, Option, Stream } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import type { IssuePipelineMembership } from '@overdeck/contracts';

import { getProjectSync, loadProjectsConfigSync, resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { extractPrefix, parseIssueId } from '../../../lib/issue-id.js';
import { projectIssueForList } from '../services/issue-list-projection.js';
import { panCliInvocation } from '../../../lib/pan-cli-invocation.js';
import { isPlanningComplete, readPlanSync } from '../../../lib/xbrief/io.js';
import { appendContinueSessionEntryForIssue } from '../../../lib/xbrief/lifecycle-io.js';
import {
  completePlanningForIssue,
} from '../../../lib/overdeck/planning-promotion.js';
import {
  abortPlanningForIssue,
  getPlanningState,
  restartFromPlan,
  startPlanningForIssue,
} from '../../../lib/overdeck/planning-sessions.js';
import { requireIssueHome } from '../../../lib/issue-home.js';
import { requestNextPart } from '../../../lib/overdeck/next-part-door.js';
import { readIssueBrief } from '../../../lib/overdeck/issue-brief.js';
import { listConversationsOnIssue } from '../../../lib/overdeck/issue-conversations.js';
import { conversationReadDependencies } from '../services/conversation-message-door.js';
import { generateTasksForIssue } from '../../../lib/overdeck/task-generation.js';
import { loadWorkspaceMetadata as loadWorkspaceMetadataStatic } from '../../../lib/remote/workspace-metadata.js';
import { resolveGitHubIssue, resolveTrackerType } from '../../../lib/tracker-utils.js';
import { rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { refuseCompletePlanning } from './self-or-internal.js';
import { inlineFinalizeAllowed } from '../../../lib/overdeck/planning-inline.js';
import { validateOrigin } from './origin-validation.js';
import { reopenWorkspaceState } from '../../../lib/reopen.js';
import { getGitHubConfig, getRallyConfig } from '../services/tracker-config.js';
import { getCostForIssueAggregate, getIssueSessionCosts } from '../../../lib/overdeck/cost-sync.js';
import { resolveIssueDailyLimit } from '../services/issue-daily-limit.js';
import { IssueDataService } from '../services/issue-data-service.js';
import { getSharedIssueService } from '../services/issue-service-singleton.js';
import { servedPageAnswer } from '../services/page-status-wake.js';
import { registeredProjectRows } from './misc/meta.js';
import { CacheService } from '../services/cache-service.js';
import { EventStoreService } from '../services/domain-services.js';
import { resolveIssueHeadlineCost } from '../services/issue-cost-resolver.js';
import { getCachedRunningAgents } from '../services/running-agents-cache.js';
import {
  readPipelineMembershipSnapshotsForProjects,
  summarizePipelineMembership,
  unavailablePipelineMembership,
} from '../services/pipeline-membership.js';
import { invalidateAgentsCache } from './agents.js';
import { isInternalAgentRequest, resolveRequestedStartedBy } from './agents/shared.js';
import { IssueLifecycle, type IssueState } from '../services/issue-lifecycle.js';
import { LinearClient } from '../services/linear-client.js';
import { GitHubClient, type GitHubClientError, type GitHubClientShape, type GitHubIssue } from '../services/github-client.js';
import { withGitHubEvent } from '../../../lib/github-quota/event.js';
import { RallyClient } from '../services/rally-client.js';
import { TrackerApiError } from '../services/typed-errors.js';
import { killSession, listSessionNames } from '../../../lib/tmux.js';
import { loadRemoteAgentState } from '../../../lib/remote/remote-agents.js';
import { saveAgentStateAndEmitEvent, saveAgentStateAndEmitEventProgram } from '../services/agent-projection.js';
import { countPendingAskUserQuestionsForAgent } from '../../../lib/agent-enrichment.js';
import { canUseHarness } from '../../../lib/harness-policy.js';
import { emitActivityEntry, emitActivityTts } from '../../../lib/activity-logger.js';
import type { LifecycleContext, StepResult, WorkflowResult } from '../../../lib/lifecycle/types.js';
import { operatorInterventionEvent } from '../../../lib/operator-interventions.js';
import {
  getCachedResourceAllocatedIssues,
  getResourceDetailIdentifiers,
  sanitizeResourceAllocatedIssues,
} from '../services/resource-discovery.js';
import {
  fetchIssuePullRequest,
  fetchIssuePullRequestDetails,
  fetchIssuePullRequestDiff,
} from '../../../lib/overdeck/pull-requests.js';
import { readPageCheckRuns } from '../../../lib/cloister/page-check-runs.js';
import { fetchIssueDiscussions } from '../../../lib/overdeck/discussions.js';
import {
  cleanupAgentStateDirs,
  cleanupWorkspaceForIssue,
  copySettingsToWorkspace,
  deepWipeIssue,
  removeCompletionMarker,
} from '../../../lib/overdeck/workspace-hygiene.js';
import {
  abortIssueTransition,
  cancelIssueTransition,
  closeIssueTransition,
  moveIssueStatus,
  reopenIssueTransition,
  resetIssueTransition,
} from '../../../lib/overdeck/issue-transitions.js';
import { withDeliberateLane } from '../../../lib/network/network-call.js';
import { bulkCloseOut, closeOutIssue } from '../../../lib/overdeck/issue-close-out.js';
import { DOD_ROWS, type DodRowId } from '../../../lib/lifecycle/dod.js';
import {
  getIssuePrd,
  getIssueTasks,
  getIssueResourceDetails,
  readResourceAllocatedIssues,
} from '../../../lib/overdeck/issue-reads.js';

const execAsync = promisify(exec);
const execFileAsync = promisify(execFile);

// ─── Shared IssueDataService singleton ───────────────────────────────────────
// Started by main.ts on boot. Updates flow through the ReadModel via
// onIssuesChanged callback → event store → WebSocket RPC.

function getIssueDataService(): IssueDataService {
  return getSharedIssueService();
}

// ─── Local helpers ────────────────────────────────────────────────────────────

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

// Read the request body as unknown JSON
const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    return text ? JSON.parse(text) : {};
  } catch {
    return {};
  }
});

async function pathIsDirectory(path: string): Promise<boolean> {
  try {
    return (await stat(path)).isDirectory();
  } catch {
    return false;
  }
}

// ─── Route: GET /api/issues ───────────────────────────────────────────────────

const getIssuesRoute = HttpRouter.add(
  'GET',
  '/api/issues',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const urlOpt = HttpServerRequest.toURL(request);
    if (Option.isNone(urlOpt)) {
      return jsonResponse({ error: 'Bad Request' }, { status: 400 });
    }
    const searchParams = urlOpt.value.searchParams;
    const cycle = searchParams.get('cycle') ?? undefined;
    const includeCompleted = searchParams.get('includeCompleted') === 'true';
    // PAN-6485: list rows carry a 512-character description prefix unless the
    // caller asks for full bodies (the Search descriptions option in Issues).
    const includeDescriptionsParam = searchParams.get('includeDescriptions');
    const includeDescriptions = includeDescriptionsParam === '1' || includeDescriptionsParam === 'true';

    const issueDataService = getIssueDataService();
    const issues = issueDataService.getIssues({ cycle, includeCompleted });
    // PAN-6440: one config snapshot for the whole loop, so every lookup reads the same version.
    const projectsConfig = loadProjectsConfigSync();
    const projects = new Map<string, NonNullable<ReturnType<typeof getProjectSync>>>();
    const projectPathByIssue = new Map<string, string>();
    for (const issue of issues) {
      const resolved = resolveProjectFromIssueSync(issue.identifier, issue.labels, projectsConfig);
      if (!resolved) continue;
      const project = projectsConfig.projects?.[resolved.projectKey] ?? null;
      if (project) {
        projects.set(resolved.projectKey, project);
        projectPathByIssue.set(issue.identifier.toUpperCase(), project.path);
      }
    }
    const membershipByIssue = new Map<string, IssuePipelineMembership>();
    const results = readPipelineMembershipSnapshotsForProjects([...projects.values()]);
    const successfulPaths = new Set<string>();
    const failedPaths = new Set<string>();
    for (const result of results) {
      if (result.error || !result.project.github_repo) failedPaths.add(result.project.path);
      else successfulPaths.add(result.project.path);
      for (const membership of result.memberships ?? []) {
        membershipByIssue.set(membership.issueId.toUpperCase(), summarizePipelineMembership(membership));
      }
    }
    return jsonResponse(issues.map((issue) => ({
      ...(includeDescriptions ? issue : projectIssueForList(issue)),
      pipelineMembership: membershipByIssue.get(issue.identifier.toUpperCase())
        ?? (failedPaths.has(projectPathByIssue.get(issue.identifier.toUpperCase()) ?? '')
          ? unavailablePipelineMembership()
          : successfulPaths.has(projectPathByIssue.get(issue.identifier.toUpperCase()) ?? '')
            ? { available: true, inPipeline: false, bucket: 'clean_terminal' as const, labelDrift: null }
            : unavailablePipelineMembership()),
    })));
  })),
);

// ─── Route: GET /api/issues/:id/verification ─────────────────────────────────
// PAN-2665: the Test/Lint tree node's live view — the per-workspace
// verification artifact (written incrementally while gates run), polled by the
// panel while running. FR-8: the artifact is the result.
const getIssueVerificationRoute = HttpRouter.add(
  'GET',
  '/api/issues/:id/verification',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    return yield* Effect.promise(async () => {
      const { readVerificationArtifact } = await import('../../../lib/cloister/verification-artifact.js');
      const { issueRecordsFolder } = await import('../../../lib/workspaces/kept-records.js');
      const { join } = await import('node:path');
      const resolved = resolveProjectFromIssueSync(id);
      const workspacePath = resolved
        ? join(resolved.projectPath, 'workspaces', `feature-${id.toLowerCase()}`)
        : null;
      // PAN-3917 FR-8: the workspace artifact IS the verification result.
      // Nothing writes a stored verification status, so there is no second source.
      const artifact = workspacePath ? readVerificationArtifact(issueRecordsFolder(id, workspacePath)) : null;
      return jsonResponse({
        issueId: id.toUpperCase(),
        artifact,
      });
    });
  })),
);

// ─── Route: POST /api/issues/:issueId/close ──────────────────────────────────

const postIssueCloseRoute = HttpRouter.add(
  'POST',
  '/api/issues/:issueId/close',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const issueId = params['issueId'] ?? '';
    if (!parseIssueId(issueId)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const body = yield* readJsonBody;
    const eventStore = yield* EventStoreService;

    return yield* closeIssueTransition({ issueId, body, eventStore });
  })),
);

// ─── Route: POST /api/issues/:id/start-planning ──────────────────────────────

const postIssueStartPlanningRoute = HttpRouter.add(
  'POST',
  '/api/issues/:id/start-planning',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const body = yield* readJsonBody;
    const eventStore = yield* EventStoreService;
    const linear = yield* LinearClient;
    const github = yield* GitHubClient;
    const rally = yield* RallyClient;
    const lifecycle = yield* IssueLifecycle;
    let startedBy: string;
    try { startedBy = resolveRequestedStartedBy(body.startedBy, yield* Effect.promise(() => isInternalAgentRequest(request))); }
    catch (error) { return jsonResponse({ error: error instanceof Error ? error.message : String(error) }, { status: 400 }); }

    return yield* startPlanningForIssue({ id, body, eventStore, linear, github, rally, lifecycle, startedBy });
  })),
);

// ─── Route: POST /api/issues/:id/next-part ───────────────────────────────────

const postIssueNextPartRoute = HttpRouter.add(
  'POST',
  '/api/issues/:id/next-part',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const unsafe = rejectUnsafeDashboardMutationRequest(request);
    if (unsafe) return unsafe;
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) return jsonResponse({ error: 'Invalid issue ID' }, { status: 400 });
    requireIssueHome(id);
    const { callerAgentId } = (yield* readJsonBody) as { callerAgentId?: unknown };
    const answer = yield* Effect.promise(() => withGitHubEvent('planning', id.toUpperCase(), () =>
      requestNextPart(id, { callerAgentId: typeof callerAgentId === 'string' ? callerAgentId : null })));
    // PAN-8466: goes on after the answer, because the command that asked dies with the session it ends.
    void answer.finish?.();
    return jsonResponse(answer.body, { status: answer.status });
  })),
);

// ─── Route: POST /api/issues/:id/abort-planning ──────────────────────────────

const postIssueAbortPlanningRoute = HttpRouter.add(
  'POST',
  '/api/issues/:id/abort-planning',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const body = yield* readJsonBody;
    const lifecycle = yield* IssueLifecycle;
    const linear = yield* LinearClient;
    const eventStore = yield* EventStoreService;

    return yield* abortPlanningForIssue({ id, body, lifecycle, linear, eventStore });
  })),
);

// ─── Route: POST /api/issues/:id/complete-planning ───────────────────────────

const postIssueCompletePlanningRoute = HttpRouter.add(
  'POST',
  '/api/issues/:id/complete-planning',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const body = yield* readJsonBody;
    const inlinePlanPending = yield* Effect.promise(() => inlineFinalizeAllowed(id, body)); // PAN-7326
    const refused = refuseCompletePlanning(request, id, undefined, { inlinePlanPending }); // PAN-5754 WI-14
    if (refused) return refused;
    const eventStore = yield* EventStoreService;
    const linear = yield* LinearClient;
    const lifecycle = yield* IssueLifecycle;
    return yield* Effect.promise(() => withGitHubEvent('planning', id.toUpperCase(), () => completePlanningForIssue({
      request,
      id,
      body,
      eventStore,
      linear,
      lifecycle,
    })));
  })),
);

// ─── Route: POST /api/issues/:id/abort ───────────────────────────────────────

const postIssueAbortRoute = HttpRouter.add(
  'POST',
  '/api/issues/:id/abort',
  httpHandler(Effect.gen(function* () {
    const refused = rejectUnsafeDashboardMutationRequest(yield* HttpServerRequest.HttpServerRequest);
    if (refused) return refused;
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const eventStore = yield* EventStoreService;

    return yield* abortIssueTransition({ id, eventStore });
  })),
);

// ─── Route: POST /api/issues/:id/reset ───────────────────────────────────────

const postIssueResetRoute = HttpRouter.add(
  'POST',
  '/api/issues/:id/reset',
  httpHandler(Effect.gen(function* () {
    const refused = rejectUnsafeDashboardMutationRequest(yield* HttpServerRequest.HttpServerRequest);
    if (refused) return refused;
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const body = yield* readJsonBody;
    const eventStore = yield* EventStoreService;

    return yield* resetIssueTransition({ id, body, eventStore });
  })),
);

// ─── Route: POST /api/issues/:id/cancel ──────────────────────────────────────

const postIssueCancelRoute = HttpRouter.add(
  'POST',
  '/api/issues/:id/cancel',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const body = yield* readJsonBody;
    const eventStore = yield* EventStoreService;

    return yield* cancelIssueTransition({ id, body, eventStore });
  })),
);

// ─── Route: POST /api/issues/:id/reopen ──────────────────────────────────────

const postIssueReopenRoute = HttpRouter.add(
  'POST',
  '/api/issues/:id/reopen',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }

    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;

    const body = yield* readJsonBody;
    const lifecycle = yield* IssueLifecycle;
    const linear = yield* LinearClient;
    const eventStore = yield* EventStoreService;

    return yield* reopenIssueTransition({ id, body, lifecycle, linear, eventStore });
  })),
);

// ─── Route: POST /api/issues/:id/restart-from-plan ────────────────────────────

const postIssueRestartFromPlanRoute = HttpRouter.add(
  'POST',
  '/api/issues/:id/restart-from-plan',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const lifecycle = yield* IssueLifecycle;
    const eventStore = yield* EventStoreService;

    return yield* restartFromPlan({ id, lifecycle, eventStore });
  })),
);

// ─── Route: POST /api/issues/:id/move-status ─────────────────────────────────

const postIssueMoveStatusRoute = HttpRouter.add(
  'POST',
  '/api/issues/:id/move-status',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const body = yield* readJsonBody;
    const eventStore = yield* EventStoreService;
    const lifecycle = yield* IssueLifecycle;

    return yield* moveIssueStatus({ id, body, eventStore, lifecycle });
  })),
);

// ─── Route: POST /api/issues/:id/cleanup-workspace ───────────────────────────

const postIssueCleanupWorkspaceRoute = HttpRouter.add(
  'POST',
  '/api/issues/:id/cleanup-workspace',
  httpHandler(Effect.gen(function* () {
    const refused = rejectUnsafeDashboardMutationRequest(yield* HttpServerRequest.HttpServerRequest);
    if (refused) return refused;
    const params = yield* HttpRouter.params;
    const rawId = params['id'] ?? '';
    const eventStore = yield* EventStoreService;
    return yield* Effect.promise(() => cleanupWorkspaceForIssue(rawId, eventStore));
  })),
);

// ─── Route: POST /api/issues/:id/deep-wipe ───────────────────────────────────

const postIssueDeepWipeRoute = HttpRouter.add(
  'POST',
  '/api/issues/:id/deep-wipe',
  httpHandler(Effect.gen(function* () {
    const refused = rejectUnsafeDashboardMutationRequest(yield* HttpServerRequest.HttpServerRequest);
    if (refused) return refused;
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    const body = yield* readJsonBody;
    const eventStore = yield* EventStoreService;
    return yield* Effect.promise(() => deepWipeIssue(id, body, eventStore));
  })),
);

// ─── Route: POST /api/issues/:id/copy-settings ───────────────────────────────

const postIssueCopySettingsRoute = HttpRouter.add(
  'POST',
  '/api/issues/:id/copy-settings',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    return yield* Effect.promise(() => copySettingsToWorkspace(id));
  })),
);

// ─── Route: POST /api/issues/:id/close-out ───────────────────────────────────

const postIssueCloseOutRoute = HttpRouter.add(
  'POST',
  '/api/issues/:id/close-out',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }

    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;

    const text = yield* request.text;
    let body: { acceptedRows?: unknown } = {};
    try {
      body = text ? JSON.parse(text) : {};
    } catch {
      return jsonResponse({ error: 'Invalid JSON body' }, { status: 400 });
    }
    const validRows = DOD_ROWS.filter(row => row.overridable).map(row => row.id);
    if (body.acceptedRows !== undefined && (
      !Array.isArray(body.acceptedRows) ||
      body.acceptedRows.some(row => typeof row !== 'string' || !validRows.includes(row as DodRowId))
    )) {
      return jsonResponse({ error: `Invalid acceptedRows; valid ids: ${validRows.join(', ')}`, validRows }, { status: 400 });
    }
    return yield* closeOutIssue(id, {
      acceptedRows: (body.acceptedRows ?? []) as DodRowId[],
      acceptedBy: 'dashboard-operator',
    });
  })),
);

// ─── Route: POST /api/issues/bulk-close-out ──────────────────────────────────

const postIssuesBulkCloseOutRoute = HttpRouter.add(
  'POST',
  '/api/issues/bulk-close-out',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;

    const text = yield* request.text;
    const body: Record<string, unknown> = (() => { try { return text ? JSON.parse(text) : {}; } catch { return {}; } })();
    return yield* bulkCloseOut(body);
  })),
);

// ─── Route: GET /api/issues/:id/prd ──────────────────────────────────────────

const getIssuePrdRoute = HttpRouter.add(
  'GET',
  '/api/issues/:id/prd',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }

    return yield* getIssuePrd(id);
  })),
);

// ─── Route: GET /api/issues/:id/brief ────────────────────────────────────────
//
// PAN-7198: what the agent worked from when the issue has no plan. A brief reads
// like a conversation, so the route has no route-scopes.ts row and needs `admin`.

const getIssueBriefRoute = HttpRouter.add(
  'GET',
  '/api/issues/:id/brief',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const parsed = parseIssueId(params['id'] ?? '');
    if (!parsed) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }

    return jsonResponse({ brief: yield* Effect.promise(() => readIssueBrief(parsed.raw, conversationReadDependencies)) });
  })),
);

// ─── Route: GET /api/issues/:id/conversations ────────────────────────────────
//
// PAN-7324: every conversation that worked on the issue, archived ones and those
// of other issues included, each with why it is here.

const getIssueConversationsRoute = HttpRouter.add(
  'GET',
  '/api/issues/:id/conversations',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const parsed = parseIssueId(params['id'] ?? '');
    if (!parsed) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }

    return jsonResponse({
      conversations: yield* Effect.promise(() => listConversationsOnIssue(parsed.raw, conversationReadDependencies.tmuxSessionExists)),
    });
  })),
);

// ─── Route: GET /api/issues/:id/tasks ────────────────────────────────────────

const getIssueTasksRoute = HttpRouter.add(
  'GET',
  '/api/issues/:id/tasks',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }

    return yield* getIssueTasks(id);
  })),
);

// ─── Route: GET /api/issues/:id/planning-state ───────────────────────────────
//
// Lightweight summary of an issue's planning artifacts:
//   { hasPlan, hasTasks, tasksCount }
// Used by kanban cards to color the xBRIEF/Tasks chips and decide whether to
// show "Generate Tasks" instead of "Tasks". Cheap so it can be polled per-card.

const getIssuePlanningStateRoute = HttpRouter.add(
  'GET',
  '/api/issues/:id/planning-state',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }

    return yield* getPlanningState(id);
  })),
);

// ─── Route: POST /api/issues/:id/generate-tasks ──────────────────────────────
//
// Runs createTasksFromXBrief() against the workspace. Same logic as
// `pan plan finalize`, exposed so the
// dashboard can offer a one-click "Generate Tasks" action when an xBRIEF plan
// exists but tasks were never created (e.g. plans authored before the
// agent-driven finalize flow shipped).

const postIssueGenerateTasksRoute = HttpRouter.add(
  'POST',
  '/api/issues/:id/generate-tasks',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }

    return yield* generateTasksForIssue(id);
  })),
);

// The next five answer a page the operator opened, and no page asks on a timer (PAN-7396).

const getIssuePrRoute = HttpRouter.add(
  'GET',
  '/api/issues/:id/pr',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const result = yield* Effect.promise(() => withDeliberateLane(() => fetchIssuePullRequest(id)));
    return jsonResponse(result);
  })),
);

const getIssuePrDiffRoute = HttpRouter.add(
  'GET',
  '/api/issues/:id/pr/diff',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const result = yield* Effect.promise(() => withDeliberateLane(() => fetchIssuePullRequestDiff(id)));
    return jsonResponse(result);
  })),
);

const getIssuePrDetailsRoute = HttpRouter.add(
  'GET',
  '/api/issues/:id/pr/details',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const result = yield* Effect.promise(() => withDeliberateLane(() => fetchIssuePullRequestDetails(id)));
    return jsonResponse(result);
  })),
);

const getIssueCheckRunsRoute = HttpRouter.add(
  'GET',
  '/api/issues/:id/check-runs',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }
    const result = yield* Effect.promise(() => withDeliberateLane(() => readPageCheckRuns(id)));
    return jsonResponse(result);
  })),
);

const getIssueDiscussionsRoute = HttpRouter.add(
  'GET',
  '/api/issues/:id/discussions',
  httpHandler(Effect.gen(function* () {
    const linear = yield* LinearClient;
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }

    const linearGetIssueId = async (ref: string): Promise<string | null> => {
      try {
        const issue = await Effect.runPromise(linear.getIssue(ref));
        return issue.id;
      } catch {
        return null;
      }
    };
    const linearGetComments = async (uuid: string) => {
      try {
        const comments = await Effect.runPromise(linear.getComments(uuid));
        return comments.map((c) => ({
          author: c.author,
          body: c.body,
          createdAt: c.createdAt,
        }));
      } catch {
        return [];
      }
    };

    const result = yield* Effect.promise(() => withDeliberateLane(() =>
      fetchIssueDiscussions(id, { linearGetIssueId, linearGetComments }),
    ));
    return jsonResponse(result);
  })),
);

// ─── Route: GET /api/issues/:id/costs ────────────────────────────────────────

const getIssueCostsRoute = HttpRouter.add(
  'GET',
  '/api/issues/:id/costs',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';
    if (!parseIssueId(id)) {
      return jsonResponse({ error: "Invalid issue ID" }, { status: 400 });
    }

    const issueData = getCostForIssueAggregate(id);
    const agents = yield* Effect.promise(() => getCachedRunningAgents());
    // PAN-6057 (D-13): today's spend against cost_limits.per_issue_usd, or null when unset.
    const dailyLimit = yield* Effect.promise(() => resolveIssueDailyLimit(id));
    const resolvedCost = resolveIssueHeadlineCost({
      issueId: id,
      aggregateCost: issueData?.totalCost,
      agents,
    });

    if (!issueData) {
      return jsonResponse({
        issueId: id.toUpperCase(),
        totalCost: 0,
        resolvedTotalCost: resolvedCost.resolvedTotalCost,
        aggregateCost: resolvedCost.aggregateCost,
        liveCost: resolvedCost.liveCost,
        totalTokens: 0,
        inputTokens: 0,
        outputTokens: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        models: {},
        providers: {},
        byModel: {},
        sessions: [],
        byStage: {},
        budget: undefined,
        budgetWarning: false,
        dailyLimit,
      });
    }

    return jsonResponse({
      issueId: id.toUpperCase(),
      totalCost: issueData.totalCost,
      resolvedTotalCost: resolvedCost.resolvedTotalCost,
      aggregateCost: resolvedCost.aggregateCost,
      liveCost: resolvedCost.liveCost,
      totalTokens: issueData.inputTokens + issueData.outputTokens + issueData.cacheReadTokens + issueData.cacheWriteTokens,
      inputTokens: issueData.inputTokens,
      outputTokens: issueData.outputTokens,
      cacheReadTokens: issueData.cacheReadTokens,
      cacheWriteTokens: issueData.cacheWriteTokens,
      models: issueData.models,
      providers: issueData.providers,
      byModel: Object.fromEntries(
        Object.entries(issueData.models).map(([model, stats]: [string, any]) => [
          model,
          { cost: stats.cost, tokens: stats.tokens },
        ])
      ),
      sessions: getIssueSessionCosts(id),
      byStage: Object.fromEntries(
        Object.entries(issueData.stages || {}).map(([stage, stats]: [string, any]) => [
          stage,
          { cost: stats.cost, tokens: stats.tokens },
        ])
      ),
      budget: undefined,
      budgetWarning: issueData.budgetWarning,
      dailyLimit,
      lastUpdated: issueData.lastUpdated,
    });
  })),
);

const getResourceAllocatedIssuesRoute = HttpRouter.add(
  'GET',
  '/api/issues/resource-allocated',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = new URL(request.url, 'http://localhost').searchParams;
    const withScan = query.get('scan') === '1';
    const withKept = query.get('kept') === '1';
    const at = Date.now();
    const answer = yield* Effect.tryPromise({
      try: () => readResourceAllocatedIssues(withScan, withKept),
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
    // The page puts these rows and the registered projects into one answer.
    if (withScan && withKept) servedPageAnswer('deckProjects', () => ({ answer, registered: registeredProjectRows() }), at);
    return jsonResponse(answer);
  })),
);

// Pipeline-membership routes live in routes/pipeline-membership.ts (PAN-2972).

const getIssueResourceDetailsRoute = HttpRouter.add(
  'GET',
  '/api/issues/:id/resource-details',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const rawId = params['id'] ?? '';
    return yield* getIssueResourceDetails(rawId);
  })),
);

// ─── Compose all routes into a single Layer ───────────────────────────────────

export const issuesRouteLayer = Layer.mergeAll(
  getIssuesRoute,
  getIssueVerificationRoute,
  postIssueCloseRoute,
  postIssueStartPlanningRoute,
  postIssueNextPartRoute,
  postIssueAbortPlanningRoute,
  postIssueCompletePlanningRoute,
  postIssueAbortRoute,
  postIssueResetRoute,
  postIssueCancelRoute,
  postIssueReopenRoute,
  postIssueRestartFromPlanRoute,
  postIssueMoveStatusRoute,
  postIssueCleanupWorkspaceRoute,
  postIssueDeepWipeRoute,
  postIssueCopySettingsRoute,
  postIssueCloseOutRoute,
  postIssuesBulkCloseOutRoute,
  getIssuePrdRoute,
  getIssueConversationsRoute,
  getIssueBriefRoute,
  getIssueTasksRoute,
  getIssuePlanningStateRoute,
  postIssueGenerateTasksRoute,
  getIssueCostsRoute,
  getResourceAllocatedIssuesRoute,
  getIssueResourceDetailsRoute,
  getIssuePrRoute,
  getIssuePrDiffRoute,
  getIssuePrDetailsRoute,
  getIssueCheckRunsRoute,
  getIssueDiscussionsRoute,
);

export default issuesRouteLayer;
