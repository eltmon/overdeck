/**
 * Usage page folds, part 1 (PAN-6056 WI-12): periods, totals, the chart
 * series, share bars, the 42-day heatmap and cache metrics.
 *
 * Pure functions over hour-grain usage rows (the usage ledger's rows,
 * `dashboard/server/services/usage-ledger.ts`) priced once with read-time
 * pricing (`priceRows`). Totals sum effective cost exactly as GET
 * /api/costs/summary does, so the 7d and 30d totals equal its week and month.
 * A row in hour -1 (an event without ts) counts in every period's totals,
 * like the summary, but never in the series or heatmap.
 */
import { isPlanAccountKey } from './account-key.js';
import { cacheWriteCost, effectivePricing, type PricingSource, type Rates, type ReadPricing } from './read-pricing.js';
import { usageWindowStarts } from './request-digest.js';

export type UsagePeriod = 'today' | '24h' | '7d' | '30d' | '90d';
export const USAGE_PERIODS: readonly UsagePeriod[] = ['today', '24h', '7d', '30d', '90d'];

export function isUsagePeriod(value: unknown): value is UsagePeriod {
  return typeof value === 'string' && (USAGE_PERIODS as readonly string[]).includes(value);
}

/** Periods whose charts have one bucket per hour. */
export const isHourlyPeriod = (period: UsagePeriod): boolean => period === 'today' || period === '24h';

/** One hour-grain usage row; the usage ledger's `LedgerRow` has this shape. */
export interface UsageRow {
  hour: number;
  provider: string;
  model: string;
  issueId: string;
  agentId: string;
  sessionId: string;
  accountKey: string | null;
  storedPriced: boolean;
  advisor: boolean;
  cost: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cacheWrite1h: number;
  cacheWriteUnknown: number;
  count: number;
  firstTs: number;
  lastTs: number;
}

export interface PricedRow extends UsageRow {
  effectiveCost: number;
  source: PricingSource;
  rates: Rates | null;
}

export const HOUR_MS = 60 * 60 * 1000;
export const DAY_MS = 24 * HOUR_MS;

const dayStartUtc = (ms: number) => Math.floor(ms / DAY_MS) * DAY_MS;
export const isoDate = (ms: number) => new Date(ms).toISOString().slice(0, 10);

/** Start of a period in ms: today, 7d and 30d are exactly the summary route's today, week and month starts. */
export function periodStart(period: UsagePeriod, now: number): number {
  switch (period) {
    case 'today': return Date.parse(usageWindowStarts(now).today);
    case '24h': return Math.floor((now - DAY_MS) / HOUR_MS) * HOUR_MS;
    case '7d': return Date.parse(usageWindowStarts(now).week);
    case '30d': return Date.parse(usageWindowStarts(now).month);
    case '90d': return dayStartUtc(now - 90 * DAY_MS);
  }
}

export function priceRows(rows: readonly UsageRow[], pricing: ReadPricing): PricedRow[] {
  return rows.map((row) => {
    const priced = effectivePricing(row, pricing);
    return { ...row, effectiveCost: priced.cost, source: priced.source, rates: priced.rates };
  });
}

export const processedTokens = (row: Pick<UsageRow, 'input' | 'output' | 'cacheRead' | 'cacheWrite'>) =>
  row.input + row.output + row.cacheRead + row.cacheWrite;

/** A session's key: the session id, else the agent id. */
export const sessionKey = (row: Pick<UsageRow, 'sessionId' | 'agentId'>) => row.sessionId || row.agentId;

export interface TokenTotals {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  processed: number;
}

export interface UsageTotals {
  cost: number;
  tokens: TokenTotals;
  events: number;
  sessions: number;
  /** Unpriced tokens ÷ processed tokens. */
  unpricedShare: number;
  /** Σ cacheRead × (input rate − cache-read rate); 0 where rates are unknown. */
  cacheSavings: number;
  /** Cost served by plan accounts ÷ cost. */
  planShare: number;
  /** Cache-write tokens without a recorded duration: counted at the lower 5-minute price (PAN-7459). */
  unknownCacheWrite: number;
}

export function cacheSavingsOf(row: PricedRow): number {
  if (!row.rates || row.cacheRead === 0) return 0;
  return (row.cacheRead * Math.max(0, row.rates.input - row.rates.cacheRead)) / 1e6;
}

export function totals(rows: readonly PricedRow[]): UsageTotals {
  const tokens: TokenTotals = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, processed: 0 };
  const sessions = new Set<string>();
  let cost = 0;
  let events = 0;
  let unpricedTokens = 0;
  let cacheSavings = 0;
  let planCost = 0;
  let unknownCacheWrite = 0;
  for (const row of rows) {
    cost += row.effectiveCost;
    events += row.count;
    tokens.input += row.input;
    tokens.output += row.output;
    tokens.cacheRead += row.cacheRead;
    tokens.cacheWrite += row.cacheWrite;
    const processed = processedTokens(row);
    tokens.processed += processed;
    if (row.source === 'unpriced') unpricedTokens += processed;
    cacheSavings += cacheSavingsOf(row);
    if (isPlanAccountKey(row.accountKey)) planCost += row.effectiveCost;
    sessions.add(sessionKey(row));
    unknownCacheWrite += row.cacheWriteUnknown;
  }
  return {
    cost,
    tokens,
    events,
    sessions: sessions.size,
    unpricedShare: tokens.processed > 0 ? unpricedTokens / tokens.processed : 0,
    cacheSavings,
    planShare: cost > 0 ? planCost / cost : 0,
    unknownCacheWrite: Math.max(0, unknownCacheWrite),
  };
}

export interface SeriesBucket {
  /** Bucket start in ms (UTC hour for today and 24h, UTC day otherwise). */
  start: number;
  byProvider: Record<string, { cost: number; tokens: number }>;
  total: { cost: number; tokens: number; unknownCacheWrite: number };
}

/** One bucket per UTC hour (today, 24h) or UTC day, from the period start through now, every provider seen. */
export function series(rows: readonly PricedRow[], period: UsagePeriod, now: number): SeriesBucket[] {
  const step = isHourlyPeriod(period) ? HOUR_MS : DAY_MS;
  const align = (ms: number) => Math.floor(ms / step) * step;
  const first = align(periodStart(period, now));
  const last = align(now);
  const providers = [...new Set(rows.filter((row) => row.hour !== -1).map((row) => row.provider))].sort();
  const buckets: SeriesBucket[] = [];
  const index = new Map<number, SeriesBucket>();
  for (let start = first; start <= last; start += step) {
    const bucket: SeriesBucket = {
      start,
      byProvider: Object.fromEntries(providers.map((provider) => [provider, { cost: 0, tokens: 0 }])),
      total: { cost: 0, tokens: 0, unknownCacheWrite: 0 },
    };
    buckets.push(bucket);
    index.set(start, bucket);
  }
  for (const row of rows) {
    if (row.hour === -1) continue;
    const bucket = index.get(align(row.hour));
    if (!bucket) continue;
    const tokens = processedTokens(row);
    bucket.byProvider[row.provider]!.cost += row.effectiveCost;
    bucket.byProvider[row.provider]!.tokens += tokens;
    bucket.total.cost += row.effectiveCost;
    bucket.total.tokens += tokens;
    bucket.total.unknownCacheWrite += row.cacheWriteUnknown;
  }
  for (const { total } of buckets) total.unknownCacheWrite = Math.max(0, total.unknownCacheWrite);
  return buckets;
}

export interface SharePart {
  key: 'input' | 'cacheRead' | 'cacheWrite' | 'output' | 'other';
  label: string;
  value: number;
}

const SHARE_LABELS: Record<SharePart['key'], string> = {
  input: 'Input', cacheRead: 'Cache read', cacheWrite: 'Cache write', output: 'Output', other: 'Other',
};

/**
 * Tokens by type, and cost by type: each token type at its effective rate, and
 * cache writes at the rate of their duration. Recorded cost that the rates
 * cannot split (long-context tiers, unknown rates) goes to "Other".
 */
export function shares(rows: readonly PricedRow[]): { tokens: SharePart[]; cost: SharePart[] } {
  const tokenSums = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0 };
  const costSums = { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, other: 0 };
  for (const row of rows) {
    tokenSums.input += row.input;
    tokenSums.cacheRead += row.cacheRead;
    tokenSums.cacheWrite += row.cacheWrite;
    tokenSums.output += row.output;
    if (!row.rates) {
      costSums.other += row.effectiveCost;
      continue;
    }
    const split = {
      input: (row.input * row.rates.input) / 1e6,
      cacheRead: (row.cacheRead * row.rates.cacheRead) / 1e6,
      cacheWrite: cacheWriteCost(row, row.rates) / 1e6,
      output: (row.output * row.rates.output) / 1e6,
    };
    const splitSum = split.input + split.cacheRead + split.cacheWrite + split.output;
    const scale = splitSum > row.effectiveCost && splitSum > 0 ? row.effectiveCost / splitSum : 1;
    for (const key of ['input', 'cacheRead', 'cacheWrite', 'output'] as const) costSums[key] += split[key] * scale;
    const rest = row.effectiveCost - splitSum;
    // Below a millionth of a cent the remainder is float noise from the split, not unsplittable cost.
    if (rest > 1e-8) costSums.other += rest;
  }
  const parts = <K extends SharePart['key']>(sums: Record<K, number>, keys: readonly K[]) =>
    keys.map((key) => ({ key, label: SHARE_LABELS[key], value: sums[key] }));
  return {
    tokens: parts(tokenSums, ['input', 'cacheRead', 'cacheWrite', 'output'] as const),
    cost: parts(costSums, ['input', 'cacheRead', 'cacheWrite', 'output', 'other'] as const),
  };
}

export interface HeatmapDay {
  date: string;
  cost: number;
  tokens: number;
  /** 0 none, 1 ≤25 %, 2 ≤50 %, 3 ≤75 %, 4 above 75 % of the busiest day. */
  costLevel: number;
  tokenLevel: number;
}

export interface Heatmap {
  days: HeatmapDay[];
  bestCostDate: string | null;
  bestTokensDate: string | null;
}

const level = (value: number, max: number) =>
  value <= 0 || max <= 0 ? 0 : value <= max * 0.25 ? 1 : value <= max * 0.5 ? 2 : value <= max * 0.75 ? 3 : 4;

/** The last 42 UTC days ending today. */
export function heatmap(rows: readonly PricedRow[], now: number): Heatmap {
  const today = dayStartUtc(now);
  const first = today - 41 * DAY_MS;
  const days = Array.from({ length: 42 }, (_, i) => ({ start: first + i * DAY_MS, cost: 0, tokens: 0 }));
  for (const row of rows) {
    if (row.hour === -1 || row.hour < first) continue;
    const day = days[Math.floor((dayStartUtc(row.hour) - first) / DAY_MS)];
    if (!day) continue;
    day.cost += row.effectiveCost;
    day.tokens += processedTokens(row);
  }
  const maxCost = Math.max(0, ...days.map((day) => day.cost));
  const maxTokens = Math.max(0, ...days.map((day) => day.tokens));
  const best = (pick: (day: { cost: number; tokens: number }) => number, max: number) => {
    if (max <= 0) return null;
    const day = days.find((candidate) => pick(candidate) === max);
    return day ? isoDate(day.start) : null;
  };
  return {
    days: days.map((day) => ({
      date: isoDate(day.start),
      cost: day.cost,
      tokens: day.tokens,
      costLevel: level(day.cost, maxCost),
      tokenLevel: level(day.tokens, maxTokens),
    })),
    bestCostDate: best((day) => day.cost, maxCost),
    bestTokensDate: best((day) => day.tokens, maxTokens),
  };
}

export interface CacheMetrics {
  /** cacheRead ÷ (input + cacheRead + cacheWrite). */
  hit: number;
  /** Events in rows that read no cache but sent input. */
  zeroCacheReadTurns: number;
}

export function cacheMetrics(rows: readonly PricedRow[]): CacheMetrics {
  let input = 0;
  let cacheRead = 0;
  let cacheWrite = 0;
  let zeroCacheReadTurns = 0;
  for (const row of rows) {
    input += row.input;
    cacheRead += row.cacheRead;
    cacheWrite += row.cacheWrite;
    if (row.cacheRead === 0 && row.input > 0) zeroCacheReadTurns += row.count;
  }
  const denominator = input + cacheRead + cacheWrite;
  return { hit: denominator > 0 ? cacheRead / denominator : 0, zeroCacheReadTurns };
}
