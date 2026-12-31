/**
 * PAN-1696 merge-train-routes: the aggregate `/api/merge-train/*` namespace.
 *
 * The merge-train (conflict-aware merge order + UAT batch trains) is a
 * per-project pipeline concern, but its only HTTP surface used to live under
 * `/api/flywheel/*` and answered for the Overdeck repo alone. These routes
 * answer for EVERY tracked project and require no active flywheel run: the
 * ready set is derived from the forge — approvals, checks, and mergeability.
 *
 * PAN-3917 W6: the flywheel routes are gone, and the merge-train config and
 * auto-merge surface that lived under `/api/flywheel/*` moved here, under
 * `/api/merge-train/config` and `/api/merge-train/auto-merge/*`. Scheduling an
 * auto-merge no longer consults a flywheel run or a review-status record: it
 * gates on the derived issue state, which is approvals plus green checks plus
 * forge mergeability (FR-9, D3).
 */

import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { layer as nodeServicesLayer } from '@effect/platform-node/NodeServices';
import { resolve } from 'node:path';
import { httpHandler } from './http-handler.js';
import { jsonResponse } from '../http-helpers.js';
import { autoMergeCanceller } from '../auto-merge-canceller.js';
import { SENDER_HEADER } from '../linked-conversation-proxy.js';
import { hasDashboardInternalToken, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import {
  findProjectByPath,
  getProjectSync,
  listProjectsSync,
  resolveProjectFromIssueSync,
  type ProjectConfig,
  type ResolvedProject,
} from '../../../lib/projects.js';
import { projectResponsibility } from '../../../lib/projects/responsible.js';
import type { MergeQueueItem } from '../../../lib/flywheel-merge-order.js';
import { gatherMergeEligibility, isMergeEligible } from '../../../lib/cloister/merge-eligibility.js';
import { emitActivityTts } from '../../../lib/activity-logger.js';
import { parseArtifactRef } from '../../../lib/forge.js';
import { validateOrigin } from './origin-validation.js';
import { AUTO_MERGE_COOLDOWN_MS } from '../../../lib/cloister/auto-merge-config.js';
import { autoMergeFromLabels, issueHoldsForUat, type AutoMergeEligibility } from '../../../lib/cloister/auto-merge-eligibility.js';
import {
  getProjectAutoMergeDefault,
  projectHoldsForUat,
  shouldHoldForUat,
  type ProjectAutoMergeDefault,
} from '../../../lib/cloister/auto-merge-policy.js';
import { getMergeBlockersPayload } from '../../../lib/cloister/merge-blockers.js';
import { listNotScheduledAutoMerges, type NotScheduledAutoMerge } from '../services/auto-merge-skip-reasons.js';
import {
  getMergeTrainBatchSize,
  getMergeTrainBatchWaitMinutes,
  isFlywheelAutoPickupBacklog,
  isFlywheelRequireUatBeforeMerge,
  isMergeTrainEnabled,
  MERGE_TRAIN_BATCH_SIZE_BOUNDS,
  MERGE_TRAIN_BATCH_WAIT_MINUTES_BOUNDS,
  parseBoundedInteger,
  setFlywheelAutoPickupBacklog,
  setFlywheelRequireUatBeforeMerge,
  setMergeTrainBatchSize,
  setMergeTrainBatchWaitMinutes,
  setMergeTrainEnabled,
} from '../../../lib/overdeck/control-settings.js';
import {
  cancelPending,
  countActionableAutoMerges,
  getActionableAutoMerge,
  listActiveAutoMerges,
  listProblemAutoMerges,
  scheduleAutoMergeWithResult,
  type PendingAutoMerge,
  type ScheduleAutoMergeInput,
  type ScheduleAutoMergeResult,
} from '../../../lib/overdeck/merge-sync.js';
import { removeQueuedMerge } from '../../../lib/overdeck/merge.js';
import { noteMergeSettled } from '../../../lib/cloister/merge-retry.js';
import { clearManualQueueRun, getMergeRun } from '../services/merge-queue-service.js';
import {
  issueIdFromBranch,
  listReadyIssuesForProject,
  listRepoPullRequestsStaleOk,
  loadIssueStatesForProject,
  type ReadyIssue,
} from '../services/derived-issue-state.js';
import { ReadySetUnavailableError } from '../../../lib/overdeck/ready-set.js';
import { readProjectGitHubRows } from '../../../lib/overdeck/project-pr-listing.js';
import type { MergeReadiness, PrFacts } from '../../../lib/cloister/pr-facts.js';
import { automaticMergeEligibility, automaticMergeGate, type AutomaticMergeOptions } from '../services/merge-set-gate.js';
import { orderPolyrepoQueue } from '../services/polyrepo-queue.js';
import { excludedAsSpanning } from '../../../lib/workspace-manager/spanning-exclusion.js';
import { deftAutoMergeHold } from '../../../lib/deft/policy.js';
// PAN-4970: moved to services/auto-merge-door-policy.js to break an import
// cycle through services/uat-train.js and services/merge-path-owner.js.
// Re-exported so existing importers (auto-merge-scheduler.ts, its tests)
// keep resolving autoMergePolicyRefusal from here.
import { autoMergePolicyRefusal, cachedIssueLabels } from '../services/auto-merge-door-policy.js';
import { getSharedIssueService } from '../services/issue-service-singleton.js';
export { autoMergePolicyRefusal };
import type { PipelineMembership } from '../../../lib/pipeline-membership.js';

const readUnknownJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    return { ok: true as const, body: text ? (JSON.parse(text) as unknown) : {} };
  } catch {
    return { ok: false as const, error: 'Request body must be valid JSON' };
  }
});

/** A plain JSON object — not null, not an array, not a primitive. */
function isJsonObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** One project's merge-train queue as served by GET /api/merge-train/queues. */
export interface MergeTrainQueueEntry {
  projectKey: string;
  projectName: string;
  /** Effective per-project flag: the project override, else the global setting. */
  enabled: boolean;
  /**
   * PAN-3965: one ready feature still gets a batch (its UAT stack). With
   * exactly one feature queued this is that feature's own hold (its label,
   * then the project, then global); otherwise the project-level hold.
   * False = one ready feature merges directly.
   */
  holdsForUat: boolean;
  /** PAN-4970: `mergesPerPr` marks the items the per-PR auto-merge scheduler owns, not this batch. */
  queue: Array<MergeQueueItem & { mergesPerPr: boolean }>;
}

/** One project's UAT generation chain as served by GET /api/merge-train/generations. */
export interface MergeTrainGenerationsEntry {
  projectKey: string;
  projectName: string;
  enabled: boolean;
  generations: unknown[];
}

/**
 * A disabled project reports an empty queue rather than being omitted, so the
 * multi-project view can render it as an explicitly-off row instead of making
 * "off" and "no ready work" look identical.
 */
async function queueEntryForProject(
  key: string,
  config: ProjectConfig,
  enabled: boolean,
): Promise<MergeTrainQueueEntry> {
  const globalRequireUat = isFlywheelRequireUatBeforeMerge();
  const holdsForUat = projectHoldsForUat(config, globalRequireUat);
  const base = { projectKey: key, projectName: config.name, enabled, holdsForUat };
  if (!enabled) return { ...base, queue: [] };

  const projectPath = resolve(config.path);
  // PAN-3917 FR-9: the ready set is the forge's — approvals, green checks, and
  // mergeability — not a scan of review-status records.
  // PAN-6944: issues with attached member projects merge as one set, never on the train.
  const candidates = (await listReadyIssuesForProject(projectPath)).filter((issue) => !excludedAsSpanning(issue.issueId));
  if (candidates.length === 0) return { ...base, queue: [] };

  const rawQueue = await orderedQueueForProject(config, projectPath, candidates);
  // PAN-4970: mark the items the per-PR auto-merge scheduler already owns —
  // this batch never claims them, and the page says so instead of promising
  // a batch that will never assemble.
  const { mergePathOwner } = await import('../services/merge-path-owner.js');
  const queue = await Promise.all(rawQueue.map(async (item) => ({
    ...item,
    mergesPerPr: (await mergePathOwner(item.issueId, projectPath, config)) === 'per-pr',
  })));
  // Review of #4017: a lone ready feature's hold is its own (label, then
  // project, then global), the same one the reconciler applies — the page must
  // not say "merges directly" for a feature that gets a UAT batch.
  if (queue.length === 1) {
    return { ...base, holdsForUat: await issueHoldsForUat(queue[0]!.issueId, config, globalRequireUat), queue };
  }
  return { ...base, queue };
}

/**
 * The ready set in merge order. PAN-3657: a polyrepo root is not a git repo,
 * so a polyrepo project orders per member repo (`orderPolyrepoQueue`, shared
 * with the reconciler); a refs outage there throws, and the caller reports
 * the project's error rather than an empty queue.
 */
async function orderedQueueForProject(
  config: ProjectConfig | null | undefined,
  projectPath: string,
  candidates: ReadyIssue[],
): Promise<MergeQueueItem[]> {
  if (config?.workspace?.type === 'polyrepo') {
    return orderPolyrepoQueue(projectPath, candidates);
  }
  // Imported here so the conflict-ordering module's git work is only loaded
  // when a queue is actually computed.
  const { computeMergeQueueFromCandidates } = await import('../../../lib/flywheel-merge-order.js');
  return Effect.runPromise(
    computeMergeQueueFromCandidates(candidates, projectPath).pipe(Effect.provide(nodeServicesLayer)),
  );
}

/**
 * PAN-1696 AC1: one entry per tracked project, with that project's effective
 * flag and queue, with no flywheel run active. One project's git failure must
 * not blank the whole response, so a failed project reports an empty queue.
 */
export async function getMergeTrainQueuesPayload(): Promise<MergeTrainQueueEntry[]> {
  const { isMergeTrainEnabledForProject } = await import('../../../lib/overdeck/merge-sync.js');
  const projects = listProjectsSync();
  const settled = await Promise.allSettled(
    projects.map(({ key, config }) =>
      queueEntryForProject(key, config, isMergeTrainEnabledForProject(config)),
    ),
  );
  return settled.flatMap((outcome, i) => {
    if (outcome.status === 'fulfilled') return [outcome.value];
    const entry = projects[i];
    if (!entry) return [];
    const reason = outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason);
    console.warn(`[merge-train] queue for project ${entry.key} failed: ${reason}`);
    return [{ projectKey: entry.key, projectName: entry.config.name, enabled: true, holdsForUat: projectHoldsForUat(entry.config, isFlywheelRequireUatBeforeMerge()), queue: [] }];
  });
}

/** PAN-1696 AC2: per-project generation chains across every tracked project. */
export async function getMergeTrainGenerationsPayload(): Promise<MergeTrainGenerationsEntry[]> {
  const { isMergeTrainEnabledForProject } = await import('../../../lib/overdeck/merge-sync.js');
  const { getUatGenerationsPayload } = await import('../services/uat-train.js');

  const settled = await Promise.allSettled(
    listProjectsSync().map(async ({ key, config }) => ({
      projectKey: key,
      projectName: config.name,
      enabled: isMergeTrainEnabledForProject(config),
      generations: await getUatGenerationsPayload(resolve(config.path)),
    })),
  );
  return settled.flatMap((outcome) => (outcome.status === 'fulfilled' ? [outcome.value] : []));
}

/**
 * PAN-7177: which issue is in which batch, for the sidebar's train chips. They are read
 * every minute, and the full answer was 550 KB.
 */
export function mergeTrainMembersView(entries: readonly MergeTrainGenerationsEntry[]) {
  return entries.map(({ projectKey, generations }) => ({
    projectKey,
    generations: (generations as Array<{ name: string; status: string; members?: Array<{ issueId: string; mergeOrder: number }> }>)
      .map(({ name, status, members = [] }) => ({
        name, status, members: members.map(({ issueId, mergeOrder }) => ({ issueId, mergeOrder })),
      })),
  }));
}

/**
 * PAN-1696 AC3: merge the first N issues of the named project's ready set,
 * one at a time, stopping at the first failure (the rest would need
 * re-rebasing). An unknown project key is a 4xx, never a silent empty merge.
 * PAN-4598: an `issueId` merges that one ready feature instead of the head of
 * the queue — the per-row Merge button. It must be in the ready set (409).
 */
export interface MergeTrainMergeNextDeps {
  getOrderedIssueIds?: (projectPath: string) => Promise<string[]>;
  merge?: (issueId: string) => Promise<{ ok: true } | { ok: false; reason: string }>;
  gatherEligibility?: (issueIds: string[]) => Promise<Map<string, PipelineMembership>>;
}

async function defaultOrderedIssueIdsForProject(projectPath: string): Promise<string[]> {
  const candidates = await listReadyIssuesForProject(projectPath);
  if (candidates.length === 0) return [];
  const queue = await orderedQueueForProject(findProjectByPath(projectPath), projectPath, candidates);
  return queue.map((item) => item.issueId);
}

async function defaultMergeOne(issueId: string): Promise<{ ok: true; queued?: string } | { ok: false; reason: string }> {
  const { triggerMerge } = await import('./workspaces/merge-ops.js');
  const r = await triggerMerge(issueId);
  if (r.success && r.outcome === 'queued') return { ok: true, queued: r.message ?? 'Queued for merge' };
  return r.success ? { ok: true } : { ok: false, reason: r.error ?? r.message ?? 'merge failed' };
}

export async function postMergeTrainMergeNextPayload(
  payload: unknown,
  deps: MergeTrainMergeNextDeps = {},
): Promise<{ status: number; body: unknown }> {
  if (!isJsonObject(payload)) {
    return { status: 400, body: { error: 'body must be a JSON object: { n, project }' } };
  }
  const body = payload as { n?: unknown; project?: unknown; issueId?: unknown };
  const n = typeof body.n === 'number' && Number.isFinite(body.n) ? Math.floor(body.n) : 0;
  if (n <= 0) return { status: 400, body: { error: 'n must be a positive integer' } };

  if (typeof body.project !== 'string' || body.project.trim() === '') {
    return { status: 400, body: { error: 'project must be a non-empty string' } };
  }
  const projectKey = body.project.trim();
  const config = getProjectSync(projectKey);
  if (!config) return { status: 404, body: { error: `Unknown project key: ${projectKey}` } };

  const { isMergeTrainEnabledForProject } = await import('../../../lib/overdeck/merge-sync.js');
  if (!isMergeTrainEnabledForProject(config)) {
    return { status: 409, body: { error: `merge-train is disabled for project ${projectKey}` } };
  }

  if (body.issueId !== undefined && (typeof body.issueId !== 'string' || body.issueId.trim() === '')) {
    return { status: 400, body: { error: 'issueId must be a non-empty string when present' } };
  }
  const requestedIssueId = typeof body.issueId === 'string' ? body.issueId.trim().toUpperCase() : null;

  let ordered: string[];
  try {
    ordered = await (deps.getOrderedIssueIds ?? defaultOrderedIssueIdsForProject)(resolve(config.path));
  } catch (err) {
    if (!(err instanceof ReadySetUnavailableError)) throw err;
    return { status: 503, body: { error: `Nothing was merged, because what is ready is not known: ${err.message}` } };
  }
  let issueIds = ordered.slice(0, n);
  if (requestedIssueId !== null) {
    const match = ordered.find((id) => id.toUpperCase() === requestedIssueId);
    if (!match) {
      return { status: 409, body: { error: `${requestedIssueId} is not in ${projectKey}'s ready set` } };
    }
    issueIds = [match];
  }
  const memberships = await (deps.gatherEligibility ?? gatherMergeEligibility)(issueIds);
  for (const issueId of issueIds) {
    const membership = memberships.get(issueId.toUpperCase());
    if (!membership || !isMergeEligible(membership)) {
      const reason = membership?.reasons.join('; ') || 'pipeline membership unavailable';
      return { status: 409, body: { error: `${issueId} is not merge-eligible: ${reason}` } };
    }
  }
  const { shipMergeBatch } = await import('../../../lib/cloister/merge-batch.js');
  const outcomes = await shipMergeBatch(issueIds, { merge: deps.merge ?? defaultMergeOne });
  return { status: 200, body: { projectKey, outcomes } };
}

/**
 * PAN-1696: forced reconcile. With `{ project }` it rebuilds that one project's
 * generation; with no body it reconciles every merge-train-enabled project.
 */
export async function postMergeTrainAssemblePayload(payload: unknown): Promise<{ status: number; body: unknown }> {
  // Only a JSON OBJECT may reach the all-projects path. `"x"`, `123`, `null` and
  // `[…]` are all valid JSON that would otherwise read as "no project named" and
  // force a git fetch/worktree sweep across every tracked repo. An absent body
  // arrives here as {} from readUnknownJsonBody, which is the deliberate form.
  if (!isJsonObject(payload)) {
    return { status: 400, body: { error: 'body must be a JSON object: {} for all projects, or { project }' } };
  }
  // Only an ABSENT project field means "every project". A PRESENT but unusable one
  // (42, null, "", {}) is a malformed SCOPED request, and letting it fall through
  // would silently widen it into the broadest git/UAT write we have.
  if ('project' in payload) {
    const raw = payload['project'];
    if (typeof raw !== 'string' || raw.trim() === '') {
      return {
        status: 400,
        body: { error: 'project must be a non-empty string; omit the field entirely to reconcile every project' },
      };
    }
    const projectKey = raw.trim();
    const config = getProjectSync(projectKey);
    if (!config) return { status: 404, body: { error: `Unknown project key: ${projectKey}` } };
    const here = projectResponsibility(projectKey);
    if (!here.ours) return { status: 409, body: { error: here.reason, refused: true } };
    const { runUatTrainReconcile } = await import('../services/uat-train.js');
    const result = await runUatTrainReconcile({ force: true, projectRoot: resolve(config.path) });
    return { status: 200, body: { projects: [{ projectKey, result }] } };
  }

  const { runUatTrainReconcileAllProjects } = await import('../services/uat-train.js');
  const results = await runUatTrainReconcileAllProjects({ force: true });
  return { status: 200, body: { projects: results } };
}

/**
 * PAN-1737 generation names contain a slash (`uat/pan-otter-0610`); URL params
 * carry the name WITHOUT the `uat/` prefix and handlers reconstitute it. Same
 * reconstruction as the legacy flywheel routes so links stay interchangeable.
 */
function uatGenerationNameFromParam(param: string): string {
  const decoded = decodeURIComponent(param);
  return decoded.startsWith('uat/') ? decoded : `uat/${decoded}`;
}

export async function postMergeTrainGenerationShipPayload(
  name: string,
  version: string,
): Promise<{ status: number; body: unknown }> {
  const { getUatGeneration } = await import('../../../lib/overdeck/merge-sync.js');
  const generation = getUatGeneration(name);
  if (!generation) return { status: 404, body: { error: `No UAT generation named ${name}` } };

  const { shipPromotedBatch, ShipPromotedBatchError } = await import('../services/generation-ship.js');
  try {
    return {
      status: 200,
      body: await shipPromotedBatch({
        generationName: name,
        projectRoot: generation.projectRoot,
        version,
      }),
    };
  } catch (error) {
    if (error instanceof ShipPromotedBatchError) {
      const status = error.reason === 'not-found' ? 404 : error.reason === 'wrong-status' ? 409 : 422;
      return { status, body: { error: error.message } };
    }
    throw error;
  }
}

// ─── Routes ───────────────────────────────────────────────────────────────────

const getMergeTrainQueuesRoute = HttpRouter.add(
  'GET',
  '/api/merge-train/queues',
  httpHandler(Effect.gen(function* () {
    return jsonResponse(yield* Effect.promise(() => getMergeTrainQueuesPayload()));
  })),
);

const getMergeTrainGenerationsRoute = HttpRouter.add(
  'GET',
  '/api/merge-train/generations',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const entries = yield* Effect.promise(() => getMergeTrainGenerationsPayload());
    const view = new URL(request.url, 'http://localhost').searchParams.get('view');
    return jsonResponse(view === 'members' ? mergeTrainMembersView(entries) : entries);
  })),
);

const postMergeTrainGenerationStackRoute = HttpRouter.add(
  'POST',
  '/api/merge-train/generations/:name/stack',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const params = yield* HttpRouter.params;
    const name = uatGenerationNameFromParam(params['name'] ?? '');
    const { postUatGenerationStackPayload } = yield* Effect.promise(() => import('../services/uat-train.js'));
    const result = yield* Effect.promise(() => postUatGenerationStackPayload(name));
    if (!result.ok) return jsonResponse({ error: result.error }, { status: result.status });
    return jsonResponse({ frontendUrl: result.frontendUrl, evicted: result.evicted });
  })),
);

const postMergeTrainGenerationPromoteRoute = HttpRouter.add(
  'POST',
  '/api/merge-train/generations/:name/promote',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const parsed = yield* readUnknownJsonBody;
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, { status: 400 });
    if (!isJsonObject(parsed.body)) {
      return jsonResponse({ error: 'body must be a JSON object: { shipVersion?, overrideStackHealth?, overrideReason? }' }, { status: 400 });
    }
    const rawShipVersion = parsed.body['shipVersion'];
    if (rawShipVersion !== undefined && (typeof rawShipVersion !== 'string' || !/^\d+\.\d+\.\d+$/.test(rawShipVersion))) {
      return jsonResponse({ error: 'shipVersion must look like 48.8.0' }, { status: 400 });
    }
    // PAN-4753 WI-9 (#3176): merging past an unhealthy UAT stack needs a reason.
    const rawOverride = parsed.body['overrideStackHealth'];
    if (rawOverride !== undefined && typeof rawOverride !== 'boolean') {
      return jsonResponse({ error: 'overrideStackHealth must be a boolean' }, { status: 400 });
    }
    const rawReason = parsed.body['overrideReason'];
    const overrideReason = typeof rawReason === 'string' ? rawReason.trim() : '';
    if (rawOverride === true && !overrideReason) {
      return jsonResponse({ error: 'overrideReason is required when overrideStackHealth is true' }, { status: 400 });
    }
    const params = yield* HttpRouter.params;
    const name = uatGenerationNameFromParam(params['name'] ?? '');
    const { postUatGenerationPromotePayload } = yield* Effect.promise(() => import('../services/uat-train.js'));
    const { firePostMergeLifecycle } = yield* Effect.promise(() => import('./specialists.js'));
    const result = yield* Effect.promise(() => postUatGenerationPromotePayload(
      name,
      firePostMergeLifecycle,
      rawShipVersion,
      rawOverride === true ? { reason: overrideReason } : undefined,
    ));
    if (!result.success) {
      const status = result.reason === 'not-found' ? 404 : result.reason === 'merge-failed' ? 500 : 409;
      return jsonResponse(result, { status });
    }
    return jsonResponse(result);
  })),
);

const postMergeTrainGenerationShipRoute = HttpRouter.add(
  'POST',
  '/api/merge-train/generations/:name/ship',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const parsed = yield* readUnknownJsonBody;
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, { status: 400 });
    if (!isJsonObject(parsed.body)) {
      return jsonResponse({ error: 'version must look like 48.8.0' }, { status: 400 });
    }
    const version = parsed.body['version'];
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) {
      return jsonResponse({ error: 'version must look like 48.8.0' }, { status: 400 });
    }

    const params = yield* HttpRouter.params;
    const name = uatGenerationNameFromParam(params['name'] ?? '');
    const result = yield* Effect.promise(() => postMergeTrainGenerationShipPayload(name, version));
    return jsonResponse(result.body, { status: result.status });
  })),
);

const postMergeTrainAssembleRoute = HttpRouter.add(
  'POST',
  '/api/merge-train/assemble',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const parsed = yield* readUnknownJsonBody;
    // Malformed JSON must 400. Coercing it to {} would silently mean "no project
    // named", i.e. a forced reconcile of EVERY tracked project — a git-heavy
    // fetch/worktree sweep across every repo triggered by a typo'd body. A
    // genuinely empty body still parses to {} in readUnknownJsonBody, so the
    // all-projects form keeps working.
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, { status: 400 });
    const result = yield* Effect.promise(() => postMergeTrainAssemblePayload(parsed.body));
    return jsonResponse(result.body, { status: result.status });
  })),
);

const postMergeTrainMergeNextRoute = HttpRouter.add(
  'POST',
  '/api/merge-train/merge-next',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return authError;
    const parsed = yield* readUnknownJsonBody;
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, { status: 400 });
    const result = yield* Effect.promise(() => postMergeTrainMergeNextPayload(parsed.body));
    return jsonResponse(result.body, { status: result.status });
  })),
);


// ─── Moved from /api/flywheel/* (PAN-3917 W6, D3) ────────────────────────────
//
// `config` and the auto-merge surface belong to the merge train, not to a
// flywheel run. The flywheel is a loop skill now (D12), so these gate on the
// derived issue state instead of a run id or a review-status record.

function requireTrustedOrigin(request: HttpServerRequest.HttpServerRequest) {
  if (hasDashboardInternalToken(request)) return null;
  const originCheck = validateOrigin(request);
  if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
  return rejectUnsafeDashboardMutationRequest(request);
}

export interface MergeTrainConfigBody {
  auto_pickup_backlog: boolean;
  require_uat_before_merge: boolean;
  merge_train_enabled: boolean;
  /** PAN-4753 D4: `merge_train.batch_size`. */
  batch_size: number;
  /** PAN-4753 D4: `merge_train.batch_wait_minutes`. */
  batch_wait_minutes: number;
}

export function getMergeTrainConfigPayload(): MergeTrainConfigBody {
  return {
    auto_pickup_backlog: isFlywheelAutoPickupBacklog(),
    require_uat_before_merge: isFlywheelRequireUatBeforeMerge(),
    merge_train_enabled: isMergeTrainEnabled(),
    batch_size: getMergeTrainBatchSize(),
    batch_wait_minutes: getMergeTrainBatchWaitMinutes(),
  };
}

export async function postMergeTrainConfigPayload(payload: unknown): Promise<{ status: number; body: unknown }> {
  if (!isJsonObject(payload)) {
    return { status: 400, body: { error: 'Request body must be a JSON object' } };
  }
  for (const key of ['auto_pickup_backlog', 'require_uat_before_merge', 'merge_train_enabled'] as const) {
    if (payload[key] !== undefined && typeof payload[key] !== 'boolean') {
      return { status: 400, body: { error: `${key} must be a boolean` } };
    }
  }
  const bounded = [
    ['batch_size', MERGE_TRAIN_BATCH_SIZE_BOUNDS],
    ['batch_wait_minutes', MERGE_TRAIN_BATCH_WAIT_MINUTES_BOUNDS],
  ] as const;
  for (const [key, bounds] of bounded) {
    if (payload[key] !== undefined && (typeof payload[key] !== 'number' || parseBoundedInteger(payload[key], bounds) === null)) {
      return { status: 400, body: { error: `${key} must be a whole number from ${bounds.min} to ${bounds.max}` } };
    }
  }
  if (payload['auto_pickup_backlog'] !== undefined) setFlywheelAutoPickupBacklog(payload['auto_pickup_backlog'] as boolean);
  if (payload['require_uat_before_merge'] !== undefined) setFlywheelRequireUatBeforeMerge(payload['require_uat_before_merge'] as boolean);
  if (payload['merge_train_enabled'] !== undefined) setMergeTrainEnabled(payload['merge_train_enabled'] as boolean);
  if (payload['batch_size'] !== undefined) setMergeTrainBatchSize(payload['batch_size'] as number);
  if (payload['batch_wait_minutes'] !== undefined) setMergeTrainBatchWaitMinutes(payload['batch_wait_minutes'] as number);
  return { status: 200, body: getMergeTrainConfigPayload() };
}

/** `checks` is absent for a merge set, which is judged only once every member is green. */
type ScheduleGate = MergeReadiness & { facts: Pick<PrFacts, 'url' | 'headSha' | 'headBranch'> & Partial<Pick<PrFacts, 'checks'>> };

export interface AutoMergeScheduleDeps {
  now?: () => Date;
  isRequireUatBeforeMerge?: () => boolean;
  /** PAN-4753: the issue's effective merge-train flag; see `autoMergePolicyRefusal`. */
  isTrainOn?: (issueId: string) => boolean;
  /** PAN-4753: dropped from a batch for a failed combined CI. */
  droppedFromBatch?: (issueId: string) => boolean;
  isEligible?: (issueId: string, options?: AutomaticMergeOptions) => Promise<AutoMergeEligibility>;
  /** The one merge gate (#4040); `automaticMergeGate` (the merge-set gate for a polyrepo issue, PAN-6070) by default. */
  mergeGate?: (issueId: string, options?: AutomaticMergeOptions) => Promise<ScheduleGate>;
  resolveProject?: (issueId: string) => ResolvedProject | null;
  schedule?: (input: ScheduleAutoMergeInput) => ScheduleAutoMergeResult;
  announce?: (issueId: string, entry: PendingAutoMerge, checksRun?: boolean) => void;
  getProjectAutoMergeDefault?: (issueId: string) => ProjectAutoMergeDefault;
  /** The issue's tracker labels; defaults to the dashboard's cached tracker row. */
  getIssueLabels?: (issueId: string) => readonly string[];
  /** #3983: true when the cached tracker row says the issue is closed. */
  isIssueClosed?: (issueId: string) => boolean;
  /** PAN-4820: the Deft human-merge hold; `deftAutoMergeHold` by default. */
  deftHold?: (issueId: string) => Promise<string | null>;
}

export interface AutoMergeCancelDeps {
  now?: () => Date;
  getPending?: (issueId: string) => PendingAutoMerge | null;
  cancel?: (id: number, cancelledBy: string) => boolean;
  countRemaining?: (issueId: string) => number;
  announce?: (issueId: string) => void;
  /** Drop the issue's waiting merge-queue entry; `removeQueuedMergeAndRun` by default. */
  removeQueued?: (issueId: string) => number;
}

function announceAutoMergeScheduled(issueId: string, entry: PendingAutoMerge, checksRun = false): void {
  const when = checksRun ? 'once its checks are green, in 5 minutes at the earliest' : 'in 5 minutes';
  emitActivityTts({
    utterance: entry.kind === 'strike'
      ? `${issueId} strike approved; merging ${when} ahead of the queue; pan merge cancel ${issueId} to abort`
      : `${issueId} auto-merging ${when}; pan merge cancel ${issueId} to abort`,
    priority: 1,
    issueId,
    source: 'dashboard',
    eventType: 'auto-merge-scheduled',
  });
}

function announceAutoMergeCancelled(issueId: string): void {
  emitActivityTts({
    utterance: `auto-merge cancelled for ${issueId}`,
    priority: 1,
    issueId,
    source: 'dashboard',
    eventType: 'auto-merge-cancelled',
  });
}

/**
 * Schedule an auto-merge. The gate is the one merge gate, `evaluateIssueMergeGate`
 * (#4040): approved (a forge review or a trusted verdict marker), green checks,
 * and `mergeable` on the PR the gate links to the issue (FR-9). PAN-6070: for a
 * polyrepo issue it is the merge-set gate, and the row carries the merge-set head.
 * PAN-7368: for one PR, checks that still run do not stand in the way; the
 * executor merges only once the whole gate passes.
 */
export async function postAutoMergeSchedulePayload(payload: unknown, deps: AutoMergeScheduleDeps = {}) {
  if (!isJsonObject(payload)) {
    return { status: 400, body: { error: 'Request body must be a JSON object' } };
  }
  const rawIssueId = payload['issueId'];
  if (typeof rawIssueId !== 'string' || rawIssueId.trim().length === 0) {
    return { status: 400, body: { error: 'issueId must be a non-empty string' } };
  }
  const issueId = rawIssueId.trim().toUpperCase();
  // PAN-4753 WI-6: a strike row merges `strike/<id>`; it is high priority, so
  // only a UAT hold batches it (R4), and it keeps the cooldown (D4).
  const kind = payload['kind'] ?? 'feature';
  if (kind !== 'feature' && kind !== 'strike') {
    return { status: 400, body: { error: "kind must be 'feature' or 'strike'" } };
  }
  const branchOptions = kind === 'strike' ? { preferBranch: `strike/${issueId.toLowerCase()}` } : {};

  const refusal = autoMergePolicyRefusal(issueId, deps, kind === 'strike' ? { branch: branchOptions.preferBranch } : {});
  if (refusal) return refusal;
  const hold = await (deps.deftHold ?? deftAutoMergeHold)(issueId);
  if (hold) return { status: 412, body: { error: hold } };

  // #3983: the automatic path needs an approval bound to the PR head.
  // PAN-7368: the window to cancel starts at the approval, while checks run. A PR without any check may never get one.
  const options = { ...branchOptions, whileChecksRun: true };
  const gate: ScheduleGate = await (deps.mergeGate ?? automaticMergeGate)(issueId, options);
  const waiting = gate.waiting === true && gate.facts.checks !== 'none';
  if (!gate.ready && !waiting) {
    return { status: 422, body: { error: `${issueId} is not ready to merge: ${gate.reason ?? 'the merge gate refused it'}` } };
  }
  // With no open strike PR the lookup falls back to the feature PR; never schedule that as a strike.
  if (branchOptions.preferBranch && (gate.facts.headBranch ?? '').toLowerCase() !== branchOptions.preferBranch) {
    return { status: 422, body: { error: `${issueId} has no open strike PR: the open PR is on ${gate.facts.headBranch ?? 'no branch'}` } };
  }

  const eligibility = await (deps.isEligible ?? automaticMergeEligibility)(issueId, options);
  if (!eligibility.eligible) {
    return { status: 422, body: { error: eligibility.reason } };
  }

  const prUrl = gate.facts.url;
  if (!prUrl) {
    return { status: 422, body: { error: `No pull request for ${issueId}` } };
  }
  const artifactRef = parseArtifactRef(prUrl);
  if (artifactRef === null) {
    return { status: 422, body: { error: `Pull request URL for ${issueId} is not a recognized forge artifact` } };
  }

  const project = (deps.resolveProject ?? resolveProjectFromIssueSync)(issueId);
  if (!project) return { status: 422, body: { error: `Unknown project for issue ${issueId}` } };

  const scheduledAt = (deps.now ?? (() => new Date()))();
  const scheduledMergeAt = new Date(scheduledAt.getTime() + AUTO_MERGE_COOLDOWN_MS);
  const result = (deps.schedule ?? scheduleAutoMergeWithResult)({
    issueId,
    prUrl,
    prNumber: artifactRef.number,
    projectKey: project.projectKey,
    forge: artifactRef.forge,
    scheduledMergeAt: scheduledMergeAt.toISOString(),
    scheduledAt: scheduledAt.toISOString(),
    ...(gate.facts.headSha ? { headSha: gate.facts.headSha } : {}),
    kind,
  });
  if (result.created) (deps.announce ?? announceAutoMergeScheduled)(issueId, result.entry, waiting);
  return { status: 200, body: result.entry };
}

const AUTO_MERGE_POLL_LIMIT = 100;

/**
 * PAN-4772: the cooldown queue plus why the scheduler's last completed pass
 * left each other candidate unscheduled.
 */
export function getPendingAutoMergePayload(): { pending: PendingAutoMerge[]; notScheduled: NotScheduledAutoMerge[] } {
  return { pending: listActiveAutoMerges(AUTO_MERGE_POLL_LIMIT), notScheduled: listNotScheduledAutoMerges() };
}

export function getAutoMergeProblemPayload(): PendingAutoMerge[] {
  return listProblemAutoMerges(AUTO_MERGE_POLL_LIMIT);
}

/** PAN-5774: drop the issue's waiting queue entry and the merge run that waited on it. */
function removeQueuedMergeAndRun(issueId: string): number {
  const removed = removeQueuedMerge(issueId);
  if (removed > 0) {
    clearManualQueueRun(issueId);
    noteMergeSettled(issueId, 'any'); // PAN-7580: nobody wants this merge any more.
  }
  return removed;
}

/** `cancelledBy` is recorded on the row and shown on the merge train (PAN-7352). */
export function deleteAutoMergePayload(issueIdParam: string, deps: AutoMergeCancelDeps = {}, cancelledBy = 'operator') {
  const issueId = issueIdParam.trim().toUpperCase();
  if (!issueId) return { status: 400, body: { error: 'issueId must be a non-empty string' } };

  const entry = (deps.getPending ?? getActionableAutoMerge)(issueId);
  if (!entry) {
    // PAN-7238: a manual merge has no auto-merge row. It waits only in the project merge queue.
    if ((deps.removeQueued ?? removeQueuedMergeAndRun)(issueId) > 0) {
      return { status: 200, body: { issueId, status: 'cancelled' as const, queued: true, remainingActionable: 0 } };
    }
    const phase = getMergeRun(issueId)?.phase;
    if (phase === 'merging' || phase === 'verifying') {
      return { status: 409, body: { error: `The merge of ${issueId} is in progress and cannot be cancelled` } };
    }
    return { status: 404, body: { error: `No pending auto-merge or waiting merge for ${issueId}` } };
  }
  if (entry.status === 'merging') {
    return { status: 409, body: { error: `Auto-merge cooldown has expired for ${issueId}; merge is in progress` } };
  }

  const cancelledAt = (deps.now ?? (() => new Date()))().toISOString();
  const cancelled = (deps.cancel ?? cancelPending)(entry.id, cancelledBy);
  if (!cancelled) {
    const raced = (deps.getPending ?? getActionableAutoMerge)(issueId);
    if (raced?.status === 'merging') {
      return { status: 409, body: { error: `Auto-merge cooldown has expired for ${issueId}; merge is in progress` } };
    }
    return { status: 404, body: { error: `No pending auto-merge for ${issueId}` } };
  }

  // #4066 review: a cancel stops the merge wherever it waits, the project
  // merge queue included.
  try {
    (deps.removeQueued ?? removeQueuedMergeAndRun)(issueId);
  } catch (error) {
    console.warn(`[auto-merge] could not drop ${issueId} from the merge queue: ${error instanceof Error ? error.message : String(error)}`);
  }
  (deps.announce ?? announceAutoMergeCancelled)(issueId);
  return {
    status: 200,
    body: {
      ...entry,
      status: 'cancelled' as const,
      cancelledAt,
      cancelledBy,
      remainingActionable: (deps.countRemaining ?? countActionableAutoMerges)(issueId),
    },
  };
}

/**
 * The effective auto-merge routing key per in-flight issue (PAN-3917, D3), and per other open issue that the
 * dashboard shows (PAN-8036): the rule needs no pull request, and its Overview offers it before there is one.
 *
 * There is no per-issue routing key record any more. The answer is derived:
 * the issue's own `auto-merge` / `hold-for-uat` tracker label (PAN-3932),
 * then its project default, then the global `require_uat_before_merge`.
 * `autoMerge: true` means the train may ship it when green; `false` means
 * hold for UAT.
 */
export async function getAutoMergePolicyPayload(): Promise<{
  issues: Array<{ issueId: string; autoMerge: boolean }>;
}> {
  const globalRequireUat = isFlywheelRequireUatBeforeMerge();
  const IN_FLIGHT = new Set(['working', 'in-review', 'changes-requested', 'ready']);

  // PAN-3925: the projects derive in parallel, each over its PR listing
  // served stale-while-revalidate, so one slow `gh pr list` no longer
  // serializes behind every other project's.
  const perProject = await Promise.all(listProjectsSync().map(async ({ config }) => {
    const projectPath = resolve(config.path);
    try {
      return await loadIssueStatesForProject(projectPath, await listCandidateIssueIds(projectPath));
    } catch (error) {
      console.warn(`[merge-train] auto-merge policy for ${config.name} failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }));

  const issues = new Map<string, boolean>();
  const add = (issueId: string, labels: readonly string[]) => {
    issues.set(issueId, !shouldHoldForUat(autoMergeFromLabels(labels), getProjectAutoMergeDefault(issueId), globalRequireUat));
  };
  for (const states of perProject) {
    if (!states) continue;
    for (const [issueId, derived] of states) {
      if (IN_FLIGHT.has(derived.state)) add(issueId, cachedIssueLabels(issueId));
    }
  }
  // The states the dashboard shows, so no request to a forge. Without a held tracker row the labels are unknown.
  const issueService = getSharedIssueService();
  for (const { issueId, state, staysLocal } of issueService.listDerivedStates()) {
    if (issues.has(issueId) || state === 'merged' || state === 'closed' || staysLocal) continue;
    const row = issueService.getTrackerIssue(issueId);
    if (row) add(issueId, row.labels);
  }
  return { issues: [...issues].map(([issueId, autoMerge]) => ({ issueId, autoMerge })) };
}

/**
 * Issue ids with a GitHub PR in the project — the only ones the train can
 * route. PAN-5791: a polyrepo project's rows come from its GitHub member
 * repos, never from its wrapper root, where `gh` always fails.
 */
async function listCandidateIssueIds(projectPath: string): Promise<string[]> {
  const rows = (await readProjectGitHubRows(projectPath, (repoPath) => listRepoPullRequestsStaleOk(repoPath))) ?? [];
  return rows.flatMap((row) => {
    const issueId = issueIdFromBranch(row.headRefName);
    return issueId ? [issueId] : [];
  });
}

const getAutoMergePolicyRoute = HttpRouter.add(
  'GET',
  '/api/merge-train/auto-merge',
  httpHandler(Effect.gen(function* () {
    return jsonResponse(yield* Effect.promise(() => getAutoMergePolicyPayload()));
  })),
);

/** Whether an autonomous merge can actually be performed (GitHub App or gh CLI). */
const getMergeBackendRoute = HttpRouter.add(
  'GET',
  '/api/merge-train/merge-backend',
  httpHandler(Effect.gen(function* () {
    const { getMergeBackendStatus } = yield* Effect.promise(() => import('../../../lib/github-app.js'));
    return jsonResponse(yield* Effect.promise(() => getMergeBackendStatus()));
  })),
);

const getMergeTrainConfigRoute = HttpRouter.add(
  'GET',
  '/api/merge-train/config',
  httpHandler(Effect.gen(function* () {
    return jsonResponse(getMergeTrainConfigPayload());
  })),
);

const postMergeTrainConfigRoute = HttpRouter.add(
  'POST',
  '/api/merge-train/config',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originError = requireTrustedOrigin(request);
    if (originError) return originError;
    const parsed = yield* readUnknownJsonBody;
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, { status: 400 });
    const result = yield* Effect.promise(() => postMergeTrainConfigPayload(parsed.body));
    return jsonResponse(result.body, { status: result.status });
  })),
);

const getPendingAutoMergeRoute = HttpRouter.add(
  'GET',
  '/api/merge-train/auto-merge/pending',
  httpHandler(Effect.gen(function* () {
    return jsonResponse(getPendingAutoMergePayload());
  })),
);

const getAutoMergeProblemsRoute = HttpRouter.add(
  'GET',
  '/api/merge-train/auto-merge/problems',
  httpHandler(Effect.gen(function* () {
    return jsonResponse(getAutoMergeProblemPayload());
  })),
);

const postAutoMergeScheduleRoute = HttpRouter.add(
  'POST',
  '/api/merge-train/auto-merge/schedule',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originError = requireTrustedOrigin(request);
    if (originError) return originError;
    const parsed = yield* readUnknownJsonBody;
    if (!parsed.ok) return jsonResponse({ error: parsed.error }, { status: 400 });
    const result = yield* Effect.promise(() => postAutoMergeSchedulePayload(parsed.body));
    return jsonResponse(result.body, { status: result.status });
  })),
);

const deleteAutoMergeRoute = HttpRouter.add(
  'DELETE',
  '/api/merge-train/auto-merge/:id',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const originError = requireTrustedOrigin(request);
    if (originError) return originError;
    const params = yield* HttpRouter.params;
    const sender = (request.headers as Record<string, string | undefined>)[SENDER_HEADER];
    const result = deleteAutoMergePayload(params['id'] ?? '', {}, autoMergeCanceller(resolveRequestCredential(request), sender));
    return jsonResponse(result.body, { status: result.status });
  })),
);

const getMergeBlockersRoute = HttpRouter.add(
  'GET',
  '/api/merge-train/merge-blockers',
  httpHandler(Effect.gen(function* () {
    return jsonResponse(getMergeBlockersPayload());
  })),
);

export const mergeTrainRouteLayer = Layer.mergeAll(
  getMergeTrainQueuesRoute,
  getMergeTrainGenerationsRoute,
  postMergeTrainGenerationStackRoute,
  postMergeTrainGenerationPromoteRoute,
  postMergeTrainGenerationShipRoute,
  postMergeTrainAssembleRoute,
  postMergeTrainMergeNextRoute,
  getMergeTrainConfigRoute,
  postMergeTrainConfigRoute,
  getAutoMergePolicyRoute,
  getMergeBackendRoute,
  getPendingAutoMergeRoute,
  getAutoMergeProblemsRoute,
  postAutoMergeScheduleRoute,
  deleteAutoMergeRoute,
  getMergeBlockersRoute,
);

export default mergeTrainRouteLayer;
