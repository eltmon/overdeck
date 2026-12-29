/**
 * GET /api/costs/summary (PAN-6894): today, week and month spend from the
 * usage ledger's rows, so a request reads only the bytes appended to
 * events.jsonl since the last read, never the whole log.
 *
 * No ledger row spans a local midnight, so a row's first event decides its
 * window. A row without a ts (hour -1) counts in every window.
 *
 * `madeUpSince` (PAN-7830) is the day from which costs were added afterwards, or null.
 * `doubleCounted` (PAN-7841) is the sum that was taken out because replies had been counted twice, with its days, or null.
 * `lateUsage` (PAN-7898) is the sum of the usage of subagents that was added afterwards, with its days, or null.
 */
import { costsMadeUpSince } from '../../../lib/costs/claude-cost-makeup.js';
import { doubleCountCorrected } from '../../../lib/costs/double-count-correction.js';
import { lateUsageAdded } from '../../../lib/costs/late-usage.js';
import { ensureLiteLlmPrices } from '../../../lib/costs/litellm-prices.js';
import { currentReadPricing } from '../../../lib/costs/read-pricing.js';
import { usageWindowStarts } from '../../../lib/costs/request-digest.js';
import { priceRows, processedTokens, type PricedRow } from '../../../lib/costs/usage-rollup-totals.js';
import { listArchivedConversations, listConversations } from '../../../lib/overdeck/conversations.js';
import { listProjectsAsync } from '../../../lib/projects.js';
import { conversationSessionsForProject, inProjectSpend, projectKeysForPrefix } from './project-spend.js';
import { getUsageLedger } from './shared-usage-ledger.js';
import type { UsageLedger } from './usage-ledger.js';

export interface CostSummaryWindow {
  totalCost: number;
  totalTokens: number;
  entryCount: number;
  byModel: Record<string, number>;
}

export interface CostSummaryDeps {
  ledger: () => UsageLedger;
  now: () => number;
  /** Session names of the conversations in the projects that use `prefix`, or in `key` when it is one of them. */
  sessions: (prefix: string, key?: string | null) => Promise<ReadonlySet<string>>;
  madeUpSince: () => string | null;
  doubleCounted: () => { usd: number; from: string; to: string } | null;
  lateUsage: () => { usd: number; from: string; to: string } | null;
}

/** PAN-5288 A-D17: a project's spend includes its conversations' events. */
async function projectSessions(prefix: string, key?: string | null): Promise<ReadonlySet<string>> {
  const projects = await listProjectsAsync();
  return conversationSessionsForProject(
    projectKeysForPrefix(prefix, projects, key),
    projects,
    [...listConversations(), ...listArchivedConversations()],
  );
}

const defaultCostSummaryDeps = (): CostSummaryDeps => ({ ledger: getUsageLedger, now: Date.now, sessions: projectSessions, madeUpSince: costsMadeUpSince, doubleCounted: doubleCountCorrected, lateUsage: lateUsageAdded });

function windowOf(rows: readonly PricedRow[]): CostSummaryWindow {
  const window: CostSummaryWindow = { totalCost: 0, totalTokens: 0, entryCount: 0, byModel: {} };
  for (const row of rows) {
    window.totalCost += row.effectiveCost;
    window.totalTokens += processedTokens(row);
    window.entryCount += row.count;
    window.byModel[row.model] = (window.byModel[row.model] ?? 0) + row.effectiveCost;
  }
  return window;
}

const since = (start: string) => {
  const ms = Date.parse(start);
  return (row: PricedRow) => row.hour === -1 || row.firstTs >= ms;
};

/** The rows of the local day, for every answer that says "today" (PAN-7871). */
export const rowsOfToday = (rows: readonly PricedRow[], now: number): PricedRow[] => rows.filter(since(usageWindowStarts(now).today));

/** `projectPrefix` is the upper-cased `?project=` value; null or '' means every project. `key` names one of the projects that share it (PAN-7807). */
export async function buildCostSummary(projectPrefix: string | null, deps: CostSummaryDeps = defaultCostSummaryDeps(), key: string | null = null) {
  const sessions = projectPrefix ? await deps.sessions(projectPrefix, key) : null;
  const ledger = deps.ledger();
  // Nothing below awaits: a later catch-up must not change rows while they are summed.
  await ledger.catchUp();
  const now = deps.now();
  const starts = usageWindowStarts(now);
  const rows = ledger.rows(Date.parse(starts.month));
  const scoped = projectPrefix && sessions ? rows.filter((row) => inProjectSpend(row, projectPrefix, sessions, key)) : rows;
  const month = priceRows(scoped, currentReadPricing());
  if (month.some((row) => row.source === 'unpriced')) void ensureLiteLlmPrices(now);
  const week = month.filter(since(starts.week));
  const today = rowsOfToday(week, now);
  return { project: projectPrefix, today: windowOf(today), week: windowOf(week), month: windowOf(month), madeUpSince: deps.madeUpSince(), doubleCounted: deps.doubleCounted(), lateUsage: deps.lateUsage() };
}
