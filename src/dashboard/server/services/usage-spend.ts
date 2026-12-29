/**
 * Usage page answers (PAN-6056 FR-9, FR-10), served by `routes/usage.ts`.
 *
 * `buildUsageSpend` catches the usage ledger up, prices its rows once with
 * read-time pricing and folds them with `lib/costs/usage-rollup-*.ts`; its today,
 * 7d and 30d totals equal GET /api/costs/summary's today, week and month, because both
 * read the same ledger (`services/cost-summary.ts`, PAN-6894).
 * `buildWindowIssues` ranks the issues that used some plan accounts since an
 * instant.
 */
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
  periodStart,
  priceRows,
  processedTokens,
  series,
  shares,
  totals,
  type UsagePeriod,
} from '../../../lib/costs/usage-rollup-totals.js';
import {
  findConversationForCostSession,
  listArchivedConversations,
  listConversations,
} from '../../../lib/overdeck/conversations.js';
import { getIssuePrefix, listProjectsAsync, resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { prefixSharers } from '../../../lib/projects-lookup-cache.js';
import { conversationSessionsForProject } from './project-spend.js';
import { getUsageLedger } from './shared-usage-ledger.js';
import type { LedgerRow, UsageLedger } from './usage-ledger.js';

const HEATMAP_DAYS = 42;

/** Issue prefix and conversation session ⇒ project, from projects.yaml and the conversation list. */
export async function buildProjectResolver(): Promise<ProjectResolver> {
  const projects = await listProjectsAsync();
  const sharers = prefixSharers(Object.fromEntries(projects.map(({ key, config }) => [key, config])), getIssuePrefix);
  const prefixToProject = new Map<string, string>();
  for (const { key, config } of projects) {
    for (const prefix of [config.issue_prefix, ...(config.issue_prefixes ?? [])]) {
      if (typeof prefix === 'string' && prefix && !sharers.has(prefix.toUpperCase()) && !prefixToProject.has(prefix.toUpperCase())) {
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
  const homes = new Map<string, string | null>();
  const homeOf = (issueId: string) => {
    if (!homes.has(issueId)) homes.set(issueId, resolveProjectFromIssueSync(issueId)?.projectKey ?? null);
    return homes.get(issueId)!;
  };
  const shared = { projects: new Map([...sharers].map(([prefix, entries]) => [prefix, entries.map(({ key }) => key)])), homeOf };
  return { prefixToProject, sessionToProject, shared };
}

/** One database lookup per distinct session per request. */
export function memoizedConversationLookup(): ConversationSessionLookup {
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
  // By first event, not by hour: a local midnight can fall inside a UTC hour, and no row spans it.
  const since = (from: number) => (row: LedgerRow) => row.hour === -1 || row.firstTs >= from;
  const seenProviders = [...new Set(allRows.filter(since(start)).map((row) => row.provider))].sort();
  const priced = priceRows(wanted ? allRows.filter((row) => wanted.has(row.provider)) : allRows, pricing);
  if (priced.some((row) => row.source === 'unpriced')) void ensureLiteLlmPrices(now);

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
