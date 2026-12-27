/** PAN-6056: a `GET /api/usage/spend` answer for the Usage page tests. */
import type { UsageSpendAnswer } from '../usageTypes';

const DAY = 24 * 60 * 60 * 1000;
export const SPEND_NOW = Date.parse('2026-12-05T12:00:00.000Z');

export function spendAnswer(over: Partial<UsageSpendAnswer> = {}): UsageSpendAnswer {
  const today = Math.floor(SPEND_NOW / DAY) * DAY;
  const series = Array.from({ length: 30 }, (_, i) => ({
    start: today - (29 - i) * DAY,
    byProvider: { anthropic: { cost: 2 + i, tokens: 1000 * (i + 1) }, openai: { cost: 1, tokens: 500 } },
    total: { cost: 3 + i, tokens: 1000 * (i + 1) + 500, unknownCacheWrite: 0 },
  }));
  return {
    period: '30d',
    start: new Date(today - 29 * DAY).toISOString(),
    generatedAt: new Date(SPEND_NOW).toISOString(),
    providers: ['anthropic', 'openai'],
    totals: {
      cost: 525,
      tokens: { input: 100_000, output: 50_000, cacheRead: 300_000, cacheWrite: 20_000, processed: 470_000 },
      events: 120,
      sessions: 14,
      unpricedShare: 0.021,
      cacheSavings: 12.5,
      planShare: 0.6,
      unknownCacheWrite: 0,
    },
    series,
    shares: {
      tokens: [
        { key: 'input', label: 'Input', value: 100_000 },
        { key: 'cacheRead', label: 'Cache read', value: 300_000 },
        { key: 'cacheWrite', label: 'Cache write', value: 20_000 },
        { key: 'output', label: 'Output', value: 50_000 },
      ],
      cost: [
        { key: 'input', label: 'Input', value: 300 },
        { key: 'cacheRead', label: 'Cache read', value: 90 },
        { key: 'cacheWrite', label: 'Cache write', value: 75 },
        { key: 'output', label: 'Output', value: 60 },
        { key: 'other', label: 'Other', value: 0 },
      ],
    },
    heatmap: {
      days: Array.from({ length: 42 }, (_, i) => ({
        date: new Date(today - (41 - i) * DAY).toISOString().slice(0, 10),
        cost: i, tokens: i * 10, costLevel: i % 5, tokenLevel: i % 5,
      })),
      bestCostDate: '2026-12-05',
      bestTokensDate: '2026-12-05',
    },
    cache: { hit: 0.71, zeroCacheReadTurns: 3 },
    breakdowns: {
      model: [
        { rank: 1, model: 'claude-sonnet-4-6', advisor: false, provider: 'anthropic', cost: 495, tokens: 400_000, share: 495 / 525, unpricedTokens: 0, unpriced: false, inferred: false, planShare: 1 },
        { rank: 2, model: 'future-model-x', advisor: false, provider: 'custom', cost: 30, tokens: 70_000, share: 30 / 525, unpricedTokens: 9_870, unpriced: true, inferred: true, planShare: 0 },
      ],
      project: [
        { project: 'overdeck', cost: 400, tokens: 300_000, share: 400 / 525, weekCost: 120, planShare: 0.5, prefixes: ['PAN'] },
        { project: 'myn', cost: 125, tokens: 170_000, share: 125 / 525, weekCost: 30, planShare: 0, prefixes: ['MIN'] },
      ],
      issue: [
        { key: 'PAN-123', label: 'PAN-123', kind: 'issue', project: 'overdeck', cost: 300, tokens: 200_000, share: 300 / 525, planShare: 1 },
        { key: 'CONVERSATIONS', label: 'Conversations', kind: 'bucket', project: null, cost: 225, tokens: 270_000, share: 225 / 525, planShare: 0.25 },
      ],
      bucket: [...series].reverse(),
    },
    sessions: [],
    stats: { agentsRun: 4, conversations: 2, issuesWithSpend: 3, activeMs: 5_400_000, trackingSince: Date.parse('2026-09-01T00:00:00Z') },
    models: {},
    ...over,
  };
}

const usageWindow = (totalCost: number) => ({ totalCost, totalTokens: 1000, entryCount: 3 });

/** A `GET /api/fleet/usage` answer for the Machines section. */
export function fleetUsageAnswer() {
  return {
    machines: [{ environmentId: 'env-self', label: 'laptop', self: true, state: 'self', cached: false, fetchedAt: null, today: usageWindow(1), week: usageWindow(5), month: usageWindow(20) }],
    allMachines: { today: usageWindow(1), week: usageWindow(5), month: usageWindow(20) },
    duplicates: { today: usageWindow(0), week: usageWindow(0), month: usageWindow(0) },
  };
}
