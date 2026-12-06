import { getCostsByIssueSnapshot } from '../services/dashboard-poll-snapshots.js';
import { jsonResponse } from "../http-helpers.js";
/**
 * Costs route module — Effect HttpRouter.Layer (PAN-428 B10)
 *
 * Implements all /api/costs/* endpoints from the Express server:
 *   GET  /api/costs/summary
 *   GET  /api/costs/by-issue
 *   GET  /api/costs/compute
 *   POST /api/costs/rebuild
 *   POST /api/costs/deduplicate
 *   GET  /api/costs/stream
 *   GET  /api/costs/trends
 *   GET  /api/costs/by-model
 *   GET  /api/costs/issue/:id
 *   GET  /api/costs/by-agent
 *   POST /api/costs/sync-wal
 *   POST /api/costs/reconcile
 *   GET  /api/costs/rolling
 */

import { Data, Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import {
  readEvents,
  readEventsSince,
  tailEvents,
  migrateAllSessions,
  rebuildCache,
  deduplicateEvents,
} from '../../../lib/costs/index.js';
import {
  reconcile as reconcileClaudeTranscripts,
  type ReconcileResult as ClaudeReconcileResult,
} from '../../../lib/costs/reconciler.js';
import {
  getCostForIssueAggregate,
  getDailyTrendsSync,
  getModelRollup,
  getCavemanExperimentData,
  getBackgroundCostBySource,
} from '../../../lib/overdeck/cost-sync.js';
import { syncWalFromAllProjects } from '../../../lib/costs/sync-wal.js';
import { readComputeCostSnapshot } from '../../../lib/costs/compute-cost.js';
import { usageWindowStarts } from '../../../lib/costs/request-digest.js';
import { currentReadPricing, effectiveCost } from '../../../lib/costs/read-pricing.js';
import { ensureLiteLlmPrices } from '../../../lib/costs/litellm-prices.js';
import { listArchivedConversations, listConversations } from '../../../lib/overdeck/conversations.js';
import { listProjectsAsync } from '../../../lib/projects.js';
import { conversationSessionsForProject, inProjectSpend, projectKeysForPrefix } from '../services/project-spend.js';
import { httpHandler } from './http-handler.js';
// PAN-1938: overdeck read door — CostResolver replaces direct DB calls for read endpoints.
// CostWriter is deferred until CostArchiveLive is wired (write endpoints stay on legacy path).
import { CostDoorLive, CostResolver, CostWriter } from '../../../lib/overdeck/cost.js';
import type { CostReconcileSummary, Window } from '../../../lib/overdeck/cost.js';
import type { IssueId } from '../../../lib/overdeck/issues.js';

// ─── Route: GET /api/costs/summary ───────────────────────────────────────────

const getCostsSummaryRoute = HttpRouter.add(
  'GET',
  '/api/costs/summary',
  httpHandler(Effect.gen(function* () {
    // PAN-1597: optional `?project=<PREFIX>` scopes the windows to one project's
    // issues (e.g. PAN-* ) so the project cockpit can show recent (today / 7d)
    // spend instead of an all-time lifetime total.
    const request = yield* HttpServerRequest.HttpServerRequest;
    const urlOpt = HttpServerRequest.toURL(request);
    const projectPrefix = (Option.isSome(urlOpt) ? urlOpt.value.searchParams.get('project') : null)?.toUpperCase() ?? null;

    return yield* Effect.tryPromise({
      try: async () => {
        // PAN-5288 D-10: "today" starts at the server's local midnight, the same
        // windows GET /api/fleet/usage uses.
        const starts = usageWindowStarts(Date.now());

        type Entry = {
          ts?: string;
          issueId?: string;
          agentId?: string;
          cost?: number;
          input?: number;
          output?: number;
          cacheRead?: number;
          cacheWrite?: number;
          model?: string;
          provider?: string;
        };
        // PAN-5288 A-D17: a project's spend includes its conversations' events.
        let scope = (entries: Entry[]) => entries;
        if (projectPrefix) {
          const projects = await listProjectsAsync();
          const sessions = conversationSessionsForProject(
            projectKeysForPrefix(projectPrefix, projects),
            projects,
            [...listConversations(), ...listArchivedConversations()],
          );
          scope = (entries) => entries.filter((e) => inProjectSpend(e, projectPrefix, sessions));
        }

        // PAN-4543: one async scan of the month window; week and today are
        // subsets. Three sync full-log scans stalled the event loop ~4.8 s.
        const monthEntries = scope(await readEventsSince(starts.month));
        const since = (start: string) => (e: Entry) => e.ts === undefined || e.ts >= start;
        const weekEntries = monthEntries.filter(since(starts.week));
        const todayEntries = weekEntries.filter(since(starts.today));

        // PAN-6056: effective cost (read-time price overrides, mappings, LiteLLM
        // inferred prices), one pricing snapshot per request.
        const pricing = currentReadPricing();
        const costOf = new Map<Entry, number>();
        let sawUnpriced = false;
        for (const e of monthEntries) {
          const priced = effectiveCost(e, pricing);
          if (priced.source === 'unpriced') sawUnpriced = true;
          costOf.set(e, priced.cost);
        }
        if (sawUnpriced) void ensureLiteLlmPrices(Date.now());

        const summarize = (entries: Entry[]) => ({
          totalCost: entries.reduce((sum, e) => sum + (costOf.get(e) ?? 0), 0),
          totalTokens: entries.reduce(
            (sum, e) => sum + ((e.input || 0) + (e.output || 0) + (e.cacheRead || 0) + (e.cacheWrite || 0)),
            0,
          ),
          entryCount: entries.length,
          byModel: entries.reduce<Record<string, number>>((acc, e) => {
            if (e.model) acc[e.model] = (acc[e.model] || 0) + (costOf.get(e) ?? 0);
            return acc;
          }, {}),
        });

        return jsonResponse({
          project: projectPrefix,
          today: summarize(todayEntries),
          week: summarize(weekEntries),
          month: summarize(monthEntries),
        });
      },
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
  })),
);

// ─── Route: GET /api/costs/by-issue ──────────────────────────────────────────

const getCostsByIssueRoute = HttpRouter.add(
  'GET',
  '/api/costs/by-issue',
  httpHandler(Effect.tryPromise({
    try: async () => {
      return jsonResponse(await getCostsByIssueSnapshot());
    },
    catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
  })),
);

// ─── Route: POST /api/costs/rebuild ──────────────────────────────────────────

const postCostsRebuildRoute = HttpRouter.add(
  'POST',
  '/api/costs/rebuild',
  httpHandler(Effect.try({
    try: () => {
      console.log('Manual cost cache rebuild requested...');
      const migrationStats = migrateAllSessions();
      const cache = rebuildCache();
      return jsonResponse({
        success: true,
        message: 'Cost cache rebuilt successfully',
        migration: {
          eventsCreated: migrationStats.eventsCreated,
          totalCost: migrationStats.totalCost,
          errors: migrationStats.errors.length,
          warnings: migrationStats.warnings.length,
        },
        cache: {
          issueCount: Object.keys(cache.issues).length,
          eventCount: cache.lastEventLine,
          lastEventTs: cache.lastEventTs,
        },
      });
    },
    catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
  })),
);

// ─── Route: POST /api/costs/deduplicate ──────────────────────────────────────

const postCostsDeduplicateRoute = HttpRouter.add(
  'POST',
  '/api/costs/deduplicate',
  httpHandler(Effect.try({
    try: () => {
      const removed = deduplicateEvents();
      return jsonResponse({
        success: true,
        message: `Deduplication complete: ${removed} duplicate event${removed !== 1 ? 's' : ''} removed`,
        removed,
      });
    },
    catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
  })),
);

// ─── Route: GET /api/costs/stream ────────────────────────────────────────────

const getCostsStreamRoute = HttpRouter.add(
  'GET',
  '/api/costs/stream',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const urlOpt = HttpServerRequest.toURL(request);
    if (Option.isNone(urlOpt)) {
      return jsonResponse({ error: 'Bad Request' }, { status: 400 });
    }
    const searchParams = urlOpt.value.searchParams;
    const since = searchParams.get('since');
    const limit = parseInt(searchParams.get('limit') ?? '50', 10);

    return yield* Effect.try({
      try: () => {
        const events = since ? readEvents({ startDate: since, limit }) : tailEvents(limit);

        const byIssue: Record<string, unknown[]> = {};
        for (const event of events) {
          const e = event as { issueId: string; ts: string; model: string; provider: string; cost: number; input: number; output: number; cacheRead: number; cacheWrite: number };
          if (!byIssue[e.issueId]) byIssue[e.issueId] = [];
          byIssue[e.issueId]!.push({
            ts: e.ts, model: e.model, provider: e.provider, cost: e.cost,
            tokens: e.input + e.output + e.cacheRead + e.cacheWrite,
          });
        }

        return jsonResponse({ events: events.slice(0, 50), byIssue, count: events.length });
      },
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
  })),
);

// ─── Route: GET /api/costs/trends ────────────────────────────────────────────

const getCostsTrendsRoute = HttpRouter.add(
  'GET',
  '/api/costs/trends',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const urlOpt = HttpServerRequest.toURL(request);
    if (Option.isNone(urlOpt)) {
      return jsonResponse({ error: 'Bad Request' }, { status: 400 });
    }
    const { searchParams } = urlOpt.value;
    const days = parseInt(searchParams.get('days') ?? '30', 10);
    const issueId = searchParams.get('issueId') ?? undefined;

    return yield* Effect.try({
      try: () => jsonResponse({ trends: getDailyTrendsSync({ days, issueId }), days, issueId: issueId ?? null }),
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
  })),
);

// ─── Route: GET /api/costs/by-model ──────────────────────────────────────────

const getCostsByModelRoute = HttpRouter.add(
  'GET',
  '/api/costs/by-model',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const urlOpt = HttpServerRequest.toURL(request);
    if (Option.isNone(urlOpt)) {
      return jsonResponse({ error: 'Bad Request' }, { status: 400 });
    }
    const issueId = urlOpt.value.searchParams.get('issueId') ?? undefined;

    return yield* Effect.try({
      try: () => jsonResponse({ models: getModelRollup(issueId), issueId: issueId ?? null }),
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
  })),
);

// ─── Route: GET /api/costs/issue/:id ─────────────────────────────────────────

const getCostsIssueRoute = HttpRouter.add(
  'GET',
  '/api/costs/issue/:id',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const id = params['id'] ?? '';

    return yield* Effect.try({
      try: () => {
        const data = getCostForIssueAggregate(id);
        if (!data) {
          return jsonResponse({ issueId: id.toUpperCase(), totalCost: 0, models: {}, stages: {} });
        }
        return jsonResponse(data);
      },
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
  })),
);

// ─── Route: GET /api/costs/by-agent ──────────────────────────────────────────
// PAN-1938: served through CostResolver (overdeck read door).
// Response shape: Rollup[] = { key: agentId, role?, cost, tokens: { input, output, cacheRead, cacheWrite } }

const getCostsByAgentRoute = HttpRouter.add(
  'GET',
  '/api/costs/by-agent',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const urlOpt = HttpServerRequest.toURL(request);
    if (Option.isNone(urlOpt)) {
      return jsonResponse({ error: 'Bad Request' }, { status: 400 });
    }
    const issueId = urlOpt.value.searchParams.get('issueId') ?? undefined;
    const resolver = yield* CostResolver;
    const agents = yield* resolver.byAgent(issueId as IssueId | undefined);
    return jsonResponse({ agents, issueId: issueId ?? null });
  })),
);

// ─── Route: POST /api/costs/sync-wal ─────────────────────────────────────────

const postCostsSyncWalRoute = HttpRouter.add(
  'POST',
  '/api/costs/sync-wal',
  httpHandler(Effect.gen(function* () {
    const result = yield* Effect.tryPromise({
      try: () => syncWalFromAllProjects(),
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
    return jsonResponse({ success: true, ...result });
  })),
);

type OverdeckReconcileSource = 'ohmypi' | 'codex' | 'prime-agent' | 'grok' | 'antigravity';
type ReconcileSourceRunner = (source: OverdeckReconcileSource) => Promise<CostReconcileSummary>;
type ClaudeReconcileRunner = () => Promise<ClaudeReconcileResult>;

const runOverdeckCostReconcileSource: ReconcileSourceRunner = (source) =>
  Effect.runPromise(
    CostWriter.use((writer) => writer.reconcile({ source })).pipe(
      Effect.provide(CostDoorLive),
    ),
  );

const runClaudeTranscriptReconcile: ClaudeReconcileRunner = () =>
  reconcileClaudeTranscripts();

export async function runCostReconcileSources(
  runSource: ReconcileSourceRunner = runOverdeckCostReconcileSource,
  runClaude: ClaudeReconcileRunner = runClaudeTranscriptReconcile,
): Promise<{ claude: ClaudeReconcileResult; ohmypi: CostReconcileSummary; codex: CostReconcileSummary; 'prime-agent': CostReconcileSummary; grok: CostReconcileSummary; antigravity: CostReconcileSummary }> {
  const [claude, ohmypi, codex, primeAgent, grok, antigravity] = await Promise.all([
    runClaude(),
    runSource('ohmypi'),
    runSource('codex'),
    runSource('prime-agent'),
    runSource('grok'),
    runSource('antigravity'),
  ]);
  return { claude, ohmypi, codex, 'prime-agent': primeAgent, grok, antigravity };
}

type CostReconcileSourcesResult = Awaited<ReturnType<typeof runCostReconcileSources>>;

export function buildCostReconcileResponse(overdeck: CostReconcileSourcesResult) {
  return {
    success: true,
    ...overdeck.claude,
    claude: overdeck.claude,
    ohmypi: overdeck.ohmypi,
    codex: overdeck.codex,
    'prime-agent': overdeck['prime-agent'],
    grok: overdeck.grok,
    antigravity: overdeck.antigravity,
    overdeck,
    skipped: {
      ohmypi: overdeck.ohmypi.skipped,
      codex: overdeck.codex.skipped,
      'prime-agent': overdeck['prime-agent'].skipped,
      grok: overdeck.grok.skipped,
      antigravity: overdeck.antigravity.skipped,
    },
    warnings: {
      ohmypi: overdeck.ohmypi.warnings,
      codex: overdeck.codex.warnings,
      'prime-agent': overdeck['prime-agent'].warnings,
      grok: overdeck.grok.warnings,
      antigravity: overdeck.antigravity.warnings,
    },
  };
}

// ─── Route: POST /api/costs/reconcile ────────────────────────────────────────
const postCostsReconcileRoute = HttpRouter.add(
  'POST',
  '/api/costs/reconcile',
  httpHandler(Effect.gen(function* () {
    const overdeck = yield* Effect.tryPromise({
      try: () => runCostReconcileSources(),
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
    console.log(
      `[reconciler] Sweep complete: claude=${overdeck.claude.eventsImported} imported, ohmypi=${overdeck.ohmypi.eventsImported} imported, codex=${overdeck.codex.eventsImported} imported, prime-agent=${overdeck['prime-agent'].eventsImported} imported, grok=${overdeck.grok.eventsImported} imported, antigravity=${overdeck.antigravity.eventsImported} imported`,
    );
    return jsonResponse(buildCostReconcileResponse(overdeck));
  })),
);

// ─── Route: GET /api/costs/experiments ───────────────────────────────────────

const getCostsExperimentsRoute = HttpRouter.add(
  'GET',
  '/api/costs/experiments',
  httpHandler(Effect.try({
    try: () => jsonResponse({ experiments: getCavemanExperimentData() }),
    catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
  })),
);

// ─── Route: GET /api/costs/background ────────────────────────────────────────
// Last-24h spend per background-AI source (PAN-1589). `?hours=` overrides.

const getCostsBackgroundRoute = HttpRouter.add(
  'GET',
  '/api/costs/background',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const url = new URL(request.url, 'http://localhost');
      const hoursParam = Number(url.searchParams.get('hours'));
      const hours = Number.isFinite(hoursParam) && hoursParam > 0 ? hoursParam : 24;
      return jsonResponse({ hours, bySource: getBackgroundCostBySource(hours) });
    }),
  ),
);

// ─── Route: GET /api/costs/compute ───────────────────────────────────────────
// PAN-5841: estimated Fly compute cost per machine, from the compute event log and the price table. No Fly API call.

class ComputeCostReadError extends Data.TaggedError('ComputeCostReadError')<{
  readonly message: string;
  readonly cause: unknown;
}> {}

export const getCostsComputeHandler = Effect.try({
  try: () => jsonResponse(readComputeCostSnapshot(Date.now())),
  catch: (cause) => new ComputeCostReadError({ message: cause instanceof Error ? cause.message : String(cause), cause }),
});

const getCostsComputeRoute = HttpRouter.add('GET', '/api/costs/compute', httpHandler(getCostsComputeHandler));

// ─── Route: GET /api/costs/rolling ───────────────────────────────────────────
// PAN-6098: rolling-window spend from cost_events (day = the last 24 hours, not
// since midnight). Backs the Pipeline page Spend tile. Not in ROUTE_SCOPES, so
// it needs admin (agent tokens never read it; see PAN-6093).

const ROLLING_WINDOWS: ReadonlyArray<Window> = ['day', 'week', 'month'];

export const getCostsRollingHandler = (windowParam: string | null) =>
  Effect.gen(function* () {
    const window = (windowParam ?? 'day') as Window;
    if (!ROLLING_WINDOWS.includes(window)) {
      return jsonResponse({ error: 'window must be day, week or month' }, { status: 400 });
    }
    const resolver = yield* CostResolver;
    return jsonResponse(yield* resolver.summary(window));
  });

const getCostsRollingRoute = HttpRouter.add(
  'GET',
  '/api/costs/rolling',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const urlOpt = HttpServerRequest.toURL(request);
    if (Option.isNone(urlOpt)) {
      return jsonResponse({ error: 'Bad Request' }, { status: 400 });
    }
    return yield* getCostsRollingHandler(urlOpt.value.searchParams.get('window'));
  })),
);

// ─── Compose all routes into a single Layer ───────────────────────────────────

export const costsRouteLayer = Layer.mergeAll(
  getCostsSummaryRoute,
  getCostsByIssueRoute,
  getCostsBackgroundRoute,
  postCostsRebuildRoute,
  postCostsDeduplicateRoute,
  getCostsStreamRoute,
  getCostsTrendsRoute,
  getCostsByModelRoute,
  getCostsIssueRoute,
  getCostsByAgentRoute,
  postCostsSyncWalRoute,
  postCostsReconcileRoute,
  getCostsExperimentsRoute,
  getCostsComputeRoute,
  getCostsRollingRoute,
);

export default costsRouteLayer;
