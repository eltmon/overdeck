/**
 * Usage page data (PAN-6056 FR-9, FR-10).
 *
 *   GET /api/usage/spend?period=24h|7d|30d|90d&providers=a,b
 *   GET /api/usage/window-issues?accountKeys=claude:native,claude:pool&since=<ISO>&limit=5
 *
 * Both read only the usage ledger (`services/usage-ledger.ts`), which tails the
 * cost archive, and price its rows once per request with read-time pricing.
 * The spend answer folds them with `lib/costs/usage-rollup-*.ts`; its 7d and
 * 30d totals equal GET /api/costs/summary's week and month. Building this
 * layer starts the ledger's first full scan so the first page open does not
 * wait for it.
 */
import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import type { ConversationSessionLookup } from '../../../lib/costs/attribution.js';
import { ensureLiteLlmPrices } from '../../../lib/costs/litellm-prices.js';
import { currentReadPricing } from '../../../lib/costs/read-pricing.js';
import {
  byBucket,
  byIssue,
  byModel,
  byProject,
  issueKeyOf,
  models,
  sessions,
  stats,
  type ProjectResolver,
} from '../../../lib/costs/usage-rollup-breakdowns.js';
import {
  DAY_MS,
  HOUR_MS,
  cacheMetrics,
  heatmap,
  isUsagePeriod,
  periodStart,
  priceRows,
  processedTokens,
  series,
  shares,
  totals,
  type PricedRow,
  type UsagePeriod,
} from '../../../lib/costs/usage-rollup-totals.js';
import {
  findConversationForCostSession,
  listArchivedConversations,
  listConversations,
} from '../../../lib/overdeck/conversations.js';
import { listProjectsAsync } from '../../../lib/projects.js';
import { jsonResponse } from '../http-helpers.js';
import { conversationSessionsForProject } from '../services/project-spend.js';
import { getUsageLedger, type UsageLedger } from '../services/usage-ledger.js';
import { httpHandler } from './http-handler.js';

export const PERIOD_ERROR = 'period must be 24h, 7d, 30d or 90d';
const HEATMAP_DAYS = 42;

function queryParams(request: HttpServerRequest.HttpServerRequest): URLSearchParams {
  const url = HttpServerRequest.toURL(request);
  return Option.isSome(url) ? url.value.searchParams : new URLSearchParams();
}

const listParam = (value: string | null): string[] =>
  (value ?? '').split(',').map((part) => part.trim()).filter(Boolean);

/** Issue prefix and conversation session ⇒ project, from projects.yaml and the conversation list. */
async function buildProjectResolver(): Promise<ProjectResolver> {
  const projects = await listProjectsAsync();
  const prefixToProject = new Map<string, string>();
  for (const { key, config } of projects) {
    for (const prefix of [config.issue_prefix, ...(config.issue_prefixes ?? [])]) {
      if (typeof prefix === 'string' && prefix && !prefixToProject.has(prefix.toUpperCase())) {
        prefixToProject.set(prefix.toUpperCase(), key);
      }
    }
  }
  const conversations = [...listConversations(), ...listArchivedConversations()];
  const sessionToProject = new Map<string, string>();
  for (const { key } of projects) {
    for (const session of conversationSessionsForProject(new Set([key]), projects, conversations)) {
      if (!sessionToProject.has(session)) sessionToProject.set(session, key);
    }
  }
  return { prefixToProject, sessionToProject };
}

/** One database lookup per distinct session per request. */
function memoizedConversationLookup(): ConversationSessionLookup {
  const cache = new Map<string, { name: string } | null>();
  return (input) => {
    const key = `${input.sessionId ?? ''}\u0000${input.agentId ?? ''}`;
    if (!cache.has(key)) cache.set(key, findConversationForCostSession(input));
    return cache.get(key) ?? null;
  };
}

export interface UsageSpendDeps {
  ledger: () => UsageLedger;
  now: () => number;
  projects: () => Promise<ProjectResolver>;
  lookup: () => ConversationSessionLookup;
}

export const defaultUsageSpendDeps = (): UsageSpendDeps => ({
  ledger: getUsageLedger,
  now: Date.now,
  projects: buildProjectResolver,
  lookup: memoizedConversationLookup,
});

/** The /api/usage/spend answer for this machine. */
export async function buildUsageSpend(period: UsagePeriod, providers: readonly string[], deps: UsageSpendDeps = defaultUsageSpendDeps()) {
  const ledger = deps.ledger();
  await ledger.catchUp();
  const now = deps.now();
  const start = periodStart(period, now);
  const weekStart = periodStart('7d', now);
  const heatmapStart = Math.floor(now / DAY_MS) * DAY_MS - (HEATMAP_DAYS - 1) * DAY_MS;
  const earliest = Math.min(start, weekStart, heatmapStart);

  const pricing = currentReadPricing();
  const wanted = providers.length > 0 ? new Set(providers) : null;
  const allRows = ledger.rows(earliest);
  const seenProviders = [...new Set(allRows.filter((row) => row.hour === -1 || row.hour >= start).map((row) => row.provider))].sort();
  const priced = priceRows(wanted ? allRows.filter((row) => wanted.has(row.provider)) : allRows, pricing);
  if (priced.some((row) => row.source === 'unpriced')) void ensureLiteLlmPrices(now);

  const since = (from: number) => (row: PricedRow) => row.hour === -1 || row.hour >= from;
  const periodRows = priced.filter(since(start));
  const weekRows = priced.filter(since(weekStart));
  const [resolver, lookup] = [await deps.projects(), deps.lookup()];

  return {
    period,
    start: new Date(start).toISOString(),
    generatedAt: new Date(now).toISOString(),
    providers: seenProviders,
    totals: totals(periodRows),
    series: series(periodRows, period, now),
    shares: shares(periodRows),
    heatmap: heatmap(priced, now),
    cache: cacheMetrics(periodRows),
    breakdowns: {
      model: byModel(periodRows),
      project: byProject(periodRows, weekRows, resolver),
      issue: byIssue(periodRows, resolver, lookup),
      bucket: byBucket(periodRows, period, now),
    },
    sessions: sessions(periodRows, resolver),
    stats: stats(periodRows, ledger.oldestTs()),
    models: models(periodRows, period, now),
  };
}

export type UsageSpendAnswer = Awaited<ReturnType<typeof buildUsageSpend>>;

/** Top issues (and no-issue buckets) by effective cost for some account keys since an instant. */
export async function buildWindowIssues(
  accountKeys: readonly string[],
  sinceMs: number,
  limit: number,
  deps: Pick<UsageSpendDeps, 'ledger' | 'lookup'> = defaultUsageSpendDeps(),
) {
  const ledger = deps.ledger();
  await ledger.catchUp();
  const keys = new Set(accountKeys);
  const rows = ledger.rows(Math.floor(sinceMs / HOUR_MS) * HOUR_MS)
    .filter((row) => row.hour !== -1 && row.lastTs >= sinceMs && row.accountKey !== null && keys.has(row.accountKey));
  const lookup = deps.lookup();
  const groups = new Map<string, { kind: 'issue' | 'bucket'; cost: number; tokens: number }>();
  for (const row of priceRows(rows, currentReadPricing())) {
    const { key, kind } = issueKeyOf(row, lookup);
    const group = groups.get(key) ?? { kind, cost: 0, tokens: 0 };
    group.cost += row.effectiveCost;
    group.tokens += processedTokens(row);
    groups.set(key, group);
  }
  return {
    issues: [...groups.entries()]
      .sort(([, a], [, b]) => b.cost - a.cost || b.tokens - a.tokens)
      .slice(0, limit)
      .map(([issueId, group]) => ({ issueId, kind: group.kind, cost: group.cost, tokens: group.tokens })),
  };
}

const getUsageSpendRoute = HttpRouter.add(
  'GET',
  '/api/usage/spend',
  httpHandler(Effect.gen(function* () {
    const params = queryParams(yield* HttpServerRequest.HttpServerRequest);
    const period = params.get('period') ?? '30d';
    if (!isUsagePeriod(period)) return jsonResponse({ error: PERIOD_ERROR }, { status: 400 });
    return yield* Effect.tryPromise({
      try: async () => jsonResponse(await buildUsageSpend(period, listParam(params.get('providers')))),
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
  })),
);

const getWindowIssuesRoute = HttpRouter.add(
  'GET',
  '/api/usage/window-issues',
  httpHandler(Effect.gen(function* () {
    const params = queryParams(yield* HttpServerRequest.HttpServerRequest);
    const accountKeys = listParam(params.get('accountKeys'));
    const sinceMs = Date.parse(params.get('since') ?? '');
    if (accountKeys.length === 0) return jsonResponse({ error: 'accountKeys is required' }, { status: 400 });
    if (!Number.isFinite(sinceMs)) return jsonResponse({ error: 'since must be an ISO timestamp' }, { status: 400 });
    const limitParam = Number.parseInt(params.get('limit') ?? '5', 10);
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 50) : 5;
    return yield* Effect.tryPromise({
      try: async () => jsonResponse(await buildWindowIssues(accountKeys, sinceMs, limit)),
      catch: (err) => new Error(err instanceof Error ? err.message : String(err)),
    });
  })),
);

/** Starts the ledger's first full scan when the router is built. */
const warmLedger = Layer.effectDiscard(Effect.sync(() => {
  void getUsageLedger().catchUp().catch(() => undefined);
}));

export const usageRouteLayer = Layer.mergeAll(getUsageSpendRoute, getWindowIssuesRoute, warmLedger);
