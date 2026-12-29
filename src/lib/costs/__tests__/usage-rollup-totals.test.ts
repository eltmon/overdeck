import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { home } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-6056-rollup-totals-'));
  process.env.HOME = dir;
  process.env.OVERDECK_HOME = path.join(dir, '.overdeck');
  return { home: dir };
});

vi.mock('../litellm-prices.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../litellm-prices.js')>()),
  ensureLiteLlmPrices: vi.fn(async () => undefined),
}));

import { invalidatePlanUsageConfig } from '../../plan-usage/config.js';
import { createUsageLedger } from '../../../dashboard/server/services/usage-ledger.js';
import { currentReadPricing, type ReadPricing } from '../read-pricing.js';
import {
  DAY_MS,
  HOUR_MS,
  cacheMetrics,
  heatmap,
  isoDate,
  periodStart,
  priceRows,
  series,
  shares,
  totals,
  type UsageRow,
} from '../usage-rollup-totals.js';

const FIXTURE = join(import.meta.dirname, '../../../../tests/fixtures/usage/events.jsonl');
const FIXTURE_ANCHOR = Date.parse('2026-12-05T12:00:00.000Z');
const archive = join(home, '.overdeck', 'costs', 'events.jsonl');
const configPath = join(home, '.overdeck', 'config.yaml');
const NO_PRICING: ReadPricing = { overrides: {}, litellm: () => null };

/** Copies the fixture with every ts moved so its anchor sits 6 h before `now`. */
function writeShiftedArchive(now: number): void {
  const shift = now - 6 * HOUR_MS - FIXTURE_ANCHOR;
  const lines = readFileSync(FIXTURE, 'utf8').trim().split('\n').map((line) => {
    const event = JSON.parse(line) as { ts?: string };
    if (event.ts) event.ts = new Date(Date.parse(event.ts) + shift).toISOString();
    return JSON.stringify(event);
  });
  mkdirSync(join(home, '.overdeck', 'costs'), { recursive: true });
  // PAN-6894: the summary route's ledger keys on inode, not just size; write
  // to a temp file and rename over the archive so a rewrite is always seen,
  // even when the new content happens to be the same size as the old.
  const tmp = `${archive}.tmp`;
  writeFileSync(tmp, lines.join('\n') + '\n');
  renameSync(tmp, archive);
}

async function summary(): Promise<{ week: { totalCost: number }; month: { totalCost: number } }> {
  const { costsRouteLayer } = await import('../../../dashboard/server/routes/costs.js');
  const req = HttpServerRequest.fromWeb(new Request('http://localhost/api/costs/summary'));
  const response = await Effect.runPromise(
    Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(costsRouteLayer), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, req))),
  );
  return JSON.parse(new TextDecoder().decode((response.body as { body?: Uint8Array }).body));
}

function row(overrides: Partial<UsageRow>): UsageRow {
  return {
    hour: 0, provider: 'anthropic', model: 'claude-sonnet-4-6', issueId: 'PAN-1', agentId: 'agent-pan-1', sessionId: 's1',
    accountKey: null, storedPriced: true, advisor: false, cost: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cacheWriteUnknown: 0, count: 1, firstTs: 0, lastTs: 0,
    ...overrides,
  };
}

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('totals equal the summary route (PAN-6056 AC-2)', () => {
  beforeEach(() => {
    rmSync(configPath, { force: true });
    invalidatePlanUsageConfig();
  });

  async function compare(): Promise<void> {
    const now = Date.now();
    writeShiftedArchive(now);
    const ledger = createUsageLedger({ file: archive, now: () => now });
    await ledger.catchUp();
    const pricing = currentReadPricing();
    const route = await summary();
    const week = totals(priceRows(ledger.rows(periodStart('7d', now)), pricing));
    const month = totals(priceRows(ledger.rows(periodStart('30d', now)), pricing));
    expect(week.cost).toBeGreaterThan(0);
    expect(week.cost).toBeCloseTo(route.week.totalCost, 9);
    expect(month.cost).toBeCloseTo(route.month.totalCost, 9);
  }

  it('without overrides', async () => {
    await compare();
  });

  it('with an override and a mapping', async () => {
    mkdirSync(join(home, '.overdeck'), { recursive: true });
    writeFileSync(configPath, [
      'usage:',
      '  model_prices:',
      '    claude-sonnet-4-6: { input: 6.1, output: 17.3 }',
      '    future-model-x: { map_to: gpt-5.5 }',
      '',
    ].join('\n'));
    invalidatePlanUsageConfig();
    await compare();
  });
});

describe('totals', () => {
  it('computes cache savings from the effective rates', () => {
    // claude-sonnet-4-6: input 3, cache read 0.3 per 1M ⇒ (3 − 0.3) × 1M / 1M
    const priced = priceRows([row({ cacheRead: 1_000_000, cost: 0.3 })], NO_PRICING);
    expect(totals(priced).cacheSavings).toBeCloseTo(2.7, 10);
  });

  it('reports unpriced share, plan share and distinct sessions', () => {
    const priced = priceRows([
      row({ accountKey: 'claude:native', cost: 3, input: 100, sessionId: 'a' }),
      row({ accountKey: 'api', cost: 1, input: 100, sessionId: 'b' }),
      row({ model: 'future-model', provider: 'custom', storedPriced: false, cost: 0, input: 200, sessionId: 'a' }),
    ], NO_PRICING);
    const result = totals(priced);
    expect(result.cost).toBe(4);
    expect(result.planShare).toBe(0.75);
    expect(result.unpricedShare).toBe(0.5);
    expect(result.sessions).toBe(2);
  });
});

describe('series', () => {
  it('uses UTC hours for 24h and leaves hour -1 rows to the totals', () => {
    const now = Date.parse('2026-12-05T12:30:00.000Z');
    const rows = priceRows([
      row({ hour: Date.parse('2026-12-05T10:00:00.000Z'), cost: 1 }),
      row({ hour: Date.parse('2026-12-05T10:00:00.000Z'), provider: 'openai', model: 'gpt-5.5', cost: 2 }),
      row({ hour: -1, cost: 5 }),
    ], NO_PRICING);
    const buckets = series(rows, '24h', now);
    expect(buckets).toHaveLength(25);
    expect(buckets.every((bucket) => bucket.start % HOUR_MS === 0)).toBe(true);
    const ten = buckets.find((bucket) => bucket.start === Date.parse('2026-12-05T10:00:00.000Z'))!;
    expect(ten.byProvider).toEqual({ anthropic: { cost: 1, tokens: 0 }, openai: { cost: 2, tokens: 0 } });
    expect(buckets.reduce((sum, bucket) => sum + bucket.total.cost, 0)).toBe(3);
    expect(totals(rows).cost).toBe(8);
  });

  it('today starts at local midnight and has hourly buckets', () => {
    const originalTz = process.env.TZ;
    try {
      process.env.TZ = 'America/New_York';
      // 20:30 on the 28th in New York.
      const now = Date.parse('2026-12-29T01:30:00.000Z');
      expect(periodStart('today', now)).toBe(Date.parse('2026-12-28T05:00:00.000Z'));
      const buckets = series([], 'today', now);
      expect(buckets.map((bucket) => bucket.start)).toEqual(
        Array.from({ length: 21 }, (_, i) => Date.parse('2026-12-28T05:00:00.000Z') + i * HOUR_MS));

      // Midnight in India is half past a UTC hour: the first bucket is the hour that holds it.
      process.env.TZ = 'Asia/Kolkata';
      expect(periodStart('today', now)).toBe(Date.parse('2026-12-28T18:30:00.000Z'));
      expect(series([], 'today', now)[0]!.start).toBe(Date.parse('2026-12-28T18:00:00.000Z'));
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  });

  it('uses UTC days for 30d, starting at the summary month start', () => {
    const now = Date.parse('2026-12-05T12:30:00.000Z');
    const buckets = series([], '30d', now);
    expect(isoDate(buckets[0]!.start)).toBe('2026-11-05');
    expect(isoDate(buckets.at(-1)!.start)).toBe('2026-12-05');
  });
});

describe('shares', () => {
  it('splits cost by type at the effective rates and puts the unsplittable rest in Other', () => {
    const priced = priceRows([
      row({ input: 1_000_000, output: 100_000, cost: 4.5 + 1 }), // rates give 3 + 1.5; 1 left for Other
      row({ model: 'future-model', provider: 'custom', storedPriced: true, cost: 2, input: 10 }), // no rates: all Other
    ], NO_PRICING);
    const result = shares(priced);
    const cost = Object.fromEntries(result.cost.map((part) => [part.key, part.value]));
    expect(cost['input']).toBeCloseTo(3, 10);
    expect(cost['output']).toBeCloseTo(1.5, 10);
    expect(cost['other']).toBeCloseTo(3, 10);
    expect(result.tokens.map((part) => part.label)).toEqual(['Input', 'Cache read', 'Cache write', 'Output']);
  });
});

describe('heatmap', () => {
  it('returns the 42 days ending today with five levels and the busiest date', () => {
    const now = Date.parse('2026-12-05T12:00:00.000Z');
    const today = Math.floor(now / DAY_MS) * DAY_MS;
    const rows = priceRows(Array.from({ length: 50 }, (_, i) => row({ hour: today - i * DAY_MS + HOUR_MS, cost: i === 3 ? 100 : (i % 4) * 10 })), NO_PRICING);
    const map = heatmap(rows, now);
    expect(map.days).toHaveLength(42);
    expect(map.days.at(-1)!.date).toBe('2026-12-05');
    expect(map.days[0]!.date).toBe('2026-10-25');
    expect(map.bestCostDate).toBe('2026-12-02');
    expect(new Set(map.days.map((day) => day.costLevel))).toEqual(new Set([0, 1, 2, 4]));
  });
});

describe('cacheMetrics', () => {
  it('computes the hit rate and counts turns that read no cache', () => {
    const priced = priceRows([row({ input: 100, cacheRead: 300, count: 4 }), row({ input: 100, cacheRead: 0, count: 3 })], NO_PRICING);
    expect(cacheMetrics(priced)).toEqual({ hit: 0.6, zeroCacheReadTurns: 3 });
  });
});

describe('cache writes of both durations (PAN-7459)', () => {
  // claude-sonnet-4-6: $3.75 per 1M for a 5-minute write, $6 for a 1-hour write.
  const mixed = row({ cacheWrite: 1_000_000, cacheWrite1h: 600_000, cost: 0.4 * 3.75 + 0.6 * 6 });

  it('puts the whole cost of 1-hour writes under Cache write, none under Other', () => {
    const cost = Object.fromEntries(shares(priceRows([mixed], NO_PRICING)).cost.map((part) => [part.key, part.value]));
    expect(cost['cacheWrite']).toBeCloseTo(5.1, 10);
    expect(cost['other']).toBe(0);
  });

  it('sums the unknown tokens before it limits them to 0, in totals and per bucket', () => {
    const now = Date.parse('2026-12-05T12:00:00.000Z');
    const today = Math.floor(now / DAY_MS) * DAY_MS;
    const priced = priceRows([
      row({ hour: today, cacheWriteUnknown: 100 }),
      row({ hour: today, accountKey: 'api', cacheWriteUnknown: -40 }),
      row({ hour: today - DAY_MS, cacheWriteUnknown: -10 }),
    ], NO_PRICING);
    expect(totals(priced).unknownCacheWrite).toBe(50);
    expect(totals(priceRows([row({ cacheWriteUnknown: -10 })], NO_PRICING)).unknownCacheWrite).toBe(0);
    expect(series(priced, '7d', now).slice(-2).map((bucket) => bucket.total.unknownCacheWrite)).toEqual([0, 60]);
  });
});
