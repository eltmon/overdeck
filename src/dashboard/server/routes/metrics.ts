import { jsonResponse } from "../http-helpers.js";
/**
 * Metrics route module — Effect HttpRouter.Layer (PAN-428 B16)
 *
 * Implements all /api/metrics/*, and /api/activity/* endpoints:
 *
 *   GET  /api/metrics/summary
 *   GET  /api/metrics/costs       (?bucket=CONVERSATIONS|FLYWHEEL|UNATTRIBUTED)
 *   GET  /api/metrics/stuck
 *   GET  /api/metrics/role-context
 *   GET  /api/activity            (?audience=&issueId=&q=&limit=)
 *   GET  /api/activity/feed       (routes/activity-feed.ts)
 *   GET  /api/activity/:id
 */

import { Data, Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { audienceOf, type ActivityAudience } from '@overdeck/contracts';
import type { StoredEvent } from '../event-store.js';
import { ALL_ROWS, yieldToEventLoop } from '../services/activity-feed-projection.js';
import { EventStoreService } from '../services/domain-services.js';
import { activityEntriesFromStoredEvents, ReadModelService } from '../read-model.js';

import { parseIssueId } from '../../../lib/issue-id.js';
import { getCloisterService } from '../../../lib/cloister/service.js';
import { getBackendPanes } from '../services/backend-inventory.js';
import { getDerivedIssueState } from '../services/derived-issue-state.js';
import { NO_ISSUE_BUCKETS, type NoIssueBucket } from '../../../lib/costs/attribution.js';
import { buildBucketSpend, buildTodaySpend, type TodaySpend } from '../services/today-spend.js';
import { getEventLoopDelaySample } from '../services/event-loop-monitor.js';
import { runDashboardDbJob } from '../services/dashboard-db-task.js';
import type { RoleContextAnswer } from '../../../lib/overdeck/role-context.js';
import { readDurableCloisterStatus } from '../services/cloister-control-surface.js';

// ─── Stuck issues, derived ────────────────────────────────────────────────────
// PAN-3917 FR-6: "stuck" is the derived `stuck` attention (idle N minutes with
// unpushed commits), not a persisted flag on a review-status row. Cached for
// 5s so the metrics endpoints do not re-read the forge per request.
// PAN-6151: concurrent requests share one in-flight computation, and the
// cache age counts from when the reads settle.
let _cachedStuckIssueIds: Set<string> | null = null;
let _cachedStuckAt = 0;
let _stuckInFlight: Promise<Set<string>> | null = null;
const STUCK_CACHE_TTL_MS = 5_000;

/**
 * The per-issue door on purpose (PAN-6151 D-4): the batch door skips the
 * branch read for issues with a PR, so it would stop counting "open PR +
 * unpushed commits + idle pane" as stuck. The server door reads branch facts
 * from the cached branch map, so this costs no per-issue git.
 */
async function computeStuckIssueIds(): Promise<Set<string>> {
  const issueIds = [...new Set(
    (await getBackendPanes())
      .filter((pane) => pane.state !== 'exited' && pane.issue)
      .map((pane) => pane.issue as string),
  )];
  const stuck = new Set<string>();
  const derived = await Promise.allSettled(issueIds.map((issueId) => getDerivedIssueState(issueId)));
  for (const outcome of derived) {
    if (outcome.status === 'fulfilled' && outcome.value.attention === 'stuck') {
      stuck.add(outcome.value.issueId.toUpperCase());
    }
  }
  _cachedStuckIssueIds = stuck;
  _cachedStuckAt = Date.now();
  return stuck;
}

export async function getStuckIssueIdsCached(): Promise<Set<string>> {
  if (_cachedStuckIssueIds && Date.now() - _cachedStuckAt < STUCK_CACHE_TTL_MS) {
    return _cachedStuckIssueIds;
  }
  _stuckInFlight ??= computeStuckIssueIds().finally(() => { _stuckInFlight = null; });
  return _stuckInFlight;
}

/** Test seam: drop the derived stuck cache and any in-flight computation. */
export function _resetStuckCacheForTests(): void {
  _cachedStuckIssueIds = null;
  _cachedStuckAt = 0;
  _stuckInFlight = null;
}
import { listGitOperations, type GitOperation } from '../../../lib/git-activity.js';
import { httpHandler } from './http-handler.js';
import { activityFeedRouteLayer } from './activity-feed.js';

/** Live panes in the shape the metrics helpers read. */
async function listRunningPanes(): Promise<Array<{ id: string; issueId?: string; tmuxActive: boolean }>> {
  return (await getBackendPanes())
    .filter((pane) => pane.state !== 'exited')
    .map((pane) => ({ id: pane.id, ...(pane.issue ? { issueId: pane.issue } : {}), tmuxActive: true }));
}

// ─── Exported helper: safe agentId→issueId map ───────────────────────────────
// Exported for unit testing — skips agents with missing/empty issueId so the
// route never throws on malformed or legacy persisted agent state.

export function buildAgentIssueMap(
  agents: Array<{ id: string; issueId?: string; tmuxActive: boolean }>,
): Map<string, string> {
  return new Map(
    agents
      .filter((a): a is typeof a & { issueId: string } => a.tmuxActive && Boolean(a.issueId))
      .map((a) => [a.id, a.issueId.toUpperCase()]),
  );
}

// ─── Exported helper: union stuck count ──────────────────────────────────────
// Exported for unit testing — used by both /api/metrics/summary and
// /api/metrics/stuck to ensure consistent stuck counts across both endpoints.

export function computeStuckCount(
  agentsNeedingAttention: string[],
  getAgentHealth: (id: string) => { state: string } | null | undefined,
  agentIdToIssueId: Map<string, string>,
  stuckIssueIds: ReadonlySet<string>,
): number {
  const persistentSet = new Set([...stuckIssueIds].map((issueId) => issueId.toUpperCase()));
  const healthSet = new Set<string>();
  for (const agentId of agentsNeedingAttention) {
    const health = getAgentHealth(agentId);
    if (health?.state === 'stuck') {
      const issueId = agentIdToIssueId.get(agentId);
      if (issueId) healthSet.add(issueId);
    }
  }
  return new Set([...healthSet, ...persistentSet]).size;
}

export function buildMetricsSummaryPayload(params: {
  status: {
    summary: {
      total: number;
      active: number;
      warning: number;
    };
    agentsNeedingAttention: string[];
  };
  spend: Pick<TodaySpend, 'dailyTotal' | 'topAgents' | 'topIssues'>;
  runningAgents: Array<{ id: string; issueId?: string; tmuxActive: boolean }>;
  stuckIssueIds: ReadonlySet<string>;
  getAgentHealth: (id: string) => { state: string } | null | undefined;
  eventLoop: ReturnType<typeof getEventLoopDelaySample>;
}) {
  const topAgents = params.spend.topAgents.slice(0, 5);
  const topIssues = params.spend.topIssues.slice(0, 5);
  const stuckCount = computeStuckCount(
    params.status.agentsNeedingAttention,
    params.getAgentHealth,
    buildAgentIssueMap(params.runningAgents),
    params.stuckIssueIds,
  );

  return {
    today: {
      totalCost: params.spend.dailyTotal,
      agentCount: params.status.summary.total,
      activeCount: params.status.summary.active,
      stuckCount,
      warningCount: params.status.summary.warning,
    },
    topSpenders: {
      agents: topAgents,
      issues: topIssues,
    },
    eventLoop: params.eventLoop,
  };
}

class TodaySpendReadError extends Data.TaggedError('TodaySpendReadError')<{ readonly cause: unknown }> {}

// ─── Route: GET /api/metrics/summary ─────────────────────────────────────────

const getMetricsSummaryRoute = HttpRouter.add(
  'GET',
  '/api/metrics/summary',
  httpHandler(Effect.gen(function* () {
    const service = getCloisterService();
    const status = yield* Effect.promise(() => readDurableCloisterStatus());

    const runningAgents = yield* Effect.promise(() => listRunningPanes());
    return jsonResponse(buildMetricsSummaryPayload({
      status,
      spend: yield* Effect.tryPromise({ try: () => buildTodaySpend(), catch: (cause) => new TodaySpendReadError({ cause }) }),
      runningAgents,
      stuckIssueIds: yield* Effect.promise(() => getStuckIssueIdsCached()),
      getAgentHealth: (id) => service.getAgentHealth(id),
      eventLoop: getEventLoopDelaySample(),
    }));
  })),
);

// ─── Route: GET /api/metrics/costs ───────────────────────────────────────────

const isNoIssueBucket = (value: string): value is NoIssueBucket =>
  (Object.values(NO_ISSUE_BUCKETS) as string[]).includes(value);

const getMetricsCostsRoute = HttpRouter.add(
  'GET',
  '/api/metrics/costs',
  httpHandler(Effect.gen(function* () {
    const url = HttpServerRequest.toURL(yield* HttpServerRequest.HttpServerRequest);
    const bucket = Option.isSome(url) ? url.value.searchParams.get('bucket') : null;
    if (bucket !== null && !isNoIssueBucket(bucket)) {
      return jsonResponse({ error: 'bucket must be CONVERSATIONS, FLYWHEEL or UNATTRIBUTED' }, { status: 400 });
    }
    return yield* Effect.tryPromise({
      try: async () => jsonResponse(bucket === null ? await buildTodaySpend() : await buildBucketSpend(bucket)),
      catch: (cause) => new TodaySpendReadError({ cause }),
    });
  })),
);

// ─── Route: GET /api/metrics/stuck ───────────────────────────────────────────

const getMetricsStuckRoute = HttpRouter.add(
  'GET',
  '/api/metrics/stuck',
  httpHandler(Effect.gen(function* () {
    const service = getCloisterService();
    const status = yield* Effect.promise(() => readDurableCloisterStatus());
    const runningAgents = yield* Effect.promise(() => listRunningPanes());
    const current = computeStuckCount(
      status.agentsNeedingAttention,
      (id) => service.getAgentHealth(id),
      buildAgentIssueMap(runningAgents),
      yield* Effect.promise(() => getStuckIssueIdsCached()),
    );
    return jsonResponse({ current, incidents: [] });
  })),
);

// ─── Route: GET /api/metrics/role-context ─────────────────────────────────────
// PAN-7459: five weeks of cost_events, so the answer is kept for 5 minutes and
// concurrent requests share one read.
const ROLE_CONTEXT_TTL_MS = 5 * 60_000;
let roleContext: { readAt: number; answer: Promise<RoleContextAnswer> } | null = null;

function roleContextAnswer(): Promise<RoleContextAnswer> {
  const now = Date.now();
  if (roleContext && now - roleContext.readAt < ROLE_CONTEXT_TTL_MS) return roleContext.answer;
  const read = { readAt: now, answer: runDashboardDbJob<RoleContextAnswer>('readRoleContext', now) };
  roleContext = read;
  // A failed read is not kept.
  read.answer.catch(() => { if (roleContext === read) roleContext = null; });
  return read.answer;
}

/** Test seam: drop the kept answer. */
export function _resetRoleContextForTests(): void {
  roleContext = null;
}

class RoleContextReadError extends Data.TaggedError('RoleContextReadError')<{ readonly cause: unknown }> {}

const getMetricsRoleContextRoute = HttpRouter.add(
  'GET',
  '/api/metrics/role-context',
  httpHandler(Effect.tryPromise({
    try: async () => jsonResponse(await roleContextAnswer()),
    catch: (cause) => new RoleContextReadError({ cause }),
  })),
);

// ─── Route: GET /api/activity ─────────────────────────────────────────────────

const DEFAULT_ACTIVITY_LIMIT = 100;
const MAX_ACTIVITY_LIMIT = 1000;
const MAX_ACTIVITY_QUERY_LENGTH = 200;
const ACTIVITY_READ_GROWTH = 4;

export interface ActivityQuery {
  /** Null: every audience. */
  readonly audiences: ReadonlySet<ActivityAudience> | null;
  readonly issueId: string | null;
  readonly q: string | null;
  readonly limit: number;
}

function isActivityAudience(value: string): value is ActivityAudience {
  return value === 'feed' || value === 'timeline' || value === 'diagnostic';
}

/** PAN-6732: the filters of GET /api/activity, or the message of a 400. A blank value counts as absent. */
export function parseActivityQuery(params: URLSearchParams): ActivityQuery | { error: string } {
  const value = (name: string): string | null => params.get(name)?.trim() || null;
  const audiences = value('audience')?.split(',').map((name) => name.trim()) ?? null;
  if (audiences !== null && !audiences.every(isActivityAudience)) {
    return { error: 'audience must be feed, timeline or diagnostic, or several of them separated by commas' };
  }
  const issueId = value('issueId');
  if (issueId !== null && !parseIssueId(issueId)) return { error: 'issueId must be an issue id such as PAN-123' };
  const q = value('q');
  if (q !== null && q.length > MAX_ACTIVITY_QUERY_LENGTH) {
    return { error: `q must be at most ${MAX_ACTIVITY_QUERY_LENGTH} characters` };
  }
  const limit = value('limit');
  if (limit !== null && !/^[1-9]\d*$/.test(limit)) return { error: 'limit must be a positive whole number' };
  return {
    audiences: audiences && new Set(audiences),
    issueId: issueId?.toUpperCase() ?? null,
    q: q?.toLowerCase() ?? null,
    limit: Math.min(limit === null ? DEFAULT_ACTIVITY_LIMIT : Number(limit), MAX_ACTIVITY_LIMIT),
  };
}

/** The newest `limit` logical activities that match. Same-id transitions merge before the filters run. */
function matchingActivities(events: ReadonlyArray<StoredEvent>, { audiences, q, limit }: ActivityQuery): unknown[] {
  const entries = activityEntriesFromStoredEvents(events, events.length) as Array<Record<string, unknown>>;
  return entries.filter((entry) => {
    if (audiences !== null && !audiences.has(audienceOf(entry))) return false;
    return q === null || [entry['message'], entry['source'], entry['issueId']]
      .some((text) => typeof text === 'string' && text.toLowerCase().includes(q));
  }).slice(0, limit);
}

const getActivityRoute = HttpRouter.add(
  'GET',
  '/api/activity',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = HttpServerRequest.toURL(request);
    const query = parseActivityQuery(Option.isSome(url) ? url.value.searchParams : new URLSearchParams());
    if ('error' in query) return jsonResponse(query, { status: 400 });

    const eventStore = yield* EventStoreService;
    if (query.issueId !== null) {
      const events = yield* eventStore.queryByTypeSince('activity.entry', 0, {
        limit: ALL_ROWS,
        payloadEquals: { path: '$.issueId', value: query.issueId },
      });
      return jsonResponse(matchingActivities(events, query));
    }
    // Query enough transitions to return the latest `limit` logical activities. When too few of them
    // match, read further back step by step: most reads find theirs long before the 7 days end, and
    // a read of everything the store retains blocks the server (PAN-6848).
    const filtered = query.audiences !== null || query.q !== null;
    for (let transitions = query.limit * 3; ; transitions *= ACTIVITY_READ_GROWTH) {
      const recent = yield* eventStore.queryByType('activity.entry', transitions);
      const matches = matchingActivities(recent, query);
      if (!filtered || matches.length >= query.limit || recent.length < transitions) return jsonResponse(matches);
      yield* Effect.promise(yieldToEventLoop);
    }
  })),
);

// ─── Route: GET /api/activity/detailed ────────────────────────────────────────

/** Oldest-first, same fields as the persisted-row response it replaces (PAN-6439). */
export function detailedActivityResponse(entries: readonly unknown[]) {
  return [...entries].reverse().map((raw) => {
    const e = (raw ?? {}) as Record<string, unknown>;
    return {
      id: e['id'] as string,
      timestamp: e['timestamp'] as string,
      source: e['source'] as string,
      level: e['level'] as string,
      message: e['message'] as string,
      details: (e['details'] as string | null | undefined) ?? null,
      issueId: (e['issueId'] as string | null | undefined) ?? null,
      triggeringEvent: (e['triggeringEvent'] as string | null | undefined) ?? null,
    };
  });
}

// PAN-6439: activity.detailed is emitOnly; the read model holds the last 200 (newest-first).
const getActivityDetailedRoute = HttpRouter.add(
  'GET',
  '/api/activity/detailed',
  httpHandler(Effect.gen(function* () {
    const readModel = yield* ReadModelService;
    const entries = yield* readModel.getDetailedActivity;
    return jsonResponse(detailedActivityResponse(entries));
  })),
);

// ─── Route: GET /api/activity/tts ─────────────────────────────────────────────

const getActivityTtsRoute = HttpRouter.add(
  'GET',
  '/api/activity/tts',
  httpHandler(Effect.gen(function* () {
    const eventStore = yield* EventStoreService;
    const events = yield* eventStore.queryByType('activity.tts', 50);
    return jsonResponse(events.map((e) => ({
      id: (e.payload as Record<string, unknown>)['id'] as string,
      timestamp: e.timestamp,
      utterance: (e.payload as Record<string, unknown>)['utterance'] as string,
      priority: (e.payload as Record<string, unknown>)['priority'] as number | null,
      issueId: (e.payload as Record<string, unknown>)['issueId'] as string | null,
    })));
  })),
);

// ─── Route: GET /api/activity/:id ────────────────────────────────────────────

const getActivityByIdRoute = HttpRouter.add(
  'GET',
  '/api/activity/:id',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const eventStore = yield* EventStoreService;
    const id = params['id'] ?? '';
    const events = yield* eventStore.queryByType('activity.entry', 1000);
    const activity = (activityEntriesFromStoredEvents(events, 1000) as Array<Record<string, unknown>>)
      .find(entry => entry['id'] === id);
    if (!activity) {
      return jsonResponse({ error: 'Activity not found' }, { status: 404 });
    }
    return jsonResponse({
      id: activity['id'],
      timestamp: activity['timestamp'],
      source: activity['source'],
      level: activity['level'],
      status: activity['status'],
      command: activity['command'],
      message: activity['message'],
      details: activity['details'],
      output: activity['output'],
      issueId: activity['issueId'],
    });
  })),
);

// ─── Route: GET /api/git-activity ─────────────────────────────────────────────
// Returns recent git_operations rows as ActivityPanel-compatible entries.
// Supports ?since=ISO&issueId=PAN-XXX&limit=N query params.

/** Parse and validate query params for GET /api/git-activity. Exported for unit testing. */
export function parseGitActivityParams(params: URLSearchParams): { since?: string; issueId?: string; limit: number } {
  const since   = params.get('since')   ?? undefined;
  const issueId = params.get('issueId') ?? undefined;
  const limitRaw = params.get('limit');
  const limitParsed = limitRaw ? parseInt(limitRaw, 10) : NaN;
  const limit   = !isNaN(limitParsed) ? Math.min(Math.max(1, limitParsed), 500) : 200;
  return { since, issueId, limit };
}

/** Map a GitOperation DB row to an ActivityPanel-compatible entry. Exported for unit testing. */
export function mapGitOperationToActivityEntry(op: GitOperation) {
  return {
    id: `git-op-${op.id ?? op.ts}`,
    timestamp: op.ts,
    source: 'git',
    level: op.status === 'success' ? 'success'
      : op.status === 'aborted' ? 'warn'
      : 'error',
    message: `${op.operation}: ${op.branch ?? '?'} [${op.status}]`,
    details: [
      op.beforeSha && `before: ${op.beforeSha}`,
      op.afterSha && `after: ${op.afterSha}`,
      op.remoteSha && `remote: ${op.remoteSha}`,
      op.error && `error: ${op.error}`,
    ].filter(Boolean).join('\n') || null,
    issueId: op.issueId ?? null,
    category: 'git',
  };
}

const getGitActivityRoute = HttpRouter.add(
  'GET',
  '/api/git-activity',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const urlOpt = HttpServerRequest.toURL(request);
    const params = Option.isSome(urlOpt) ? urlOpt.value.searchParams : new URLSearchParams();

    const { since, issueId, limit } = parseGitActivityParams(params);

    const ops = listGitOperations({ since, issueId, limit });
    const entries = ops.map(mapGitOperationToActivityEntry);
    return jsonResponse(entries);
  }))
);


// ─── Compose all routes into a single Layer ───────────────────────────────────

export const metricsRouteLayer = Layer.mergeAll(
  getMetricsSummaryRoute,
  getMetricsCostsRoute,
  getMetricsStuckRoute,
  getMetricsRoleContextRoute,
  getActivityRoute,
  activityFeedRouteLayer,
  getActivityDetailedRoute,
  getActivityTtsRoute,
  getActivityByIdRoute,
  getGitActivityRoute,
);

export default metricsRouteLayer;
