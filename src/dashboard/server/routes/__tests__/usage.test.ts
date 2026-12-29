/** PAN-6056 WI-14: GET /api/usage/spend and GET /api/usage/window-issues. */
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const { home } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-6056-usage-route-'));
  process.env.HOME = dir;
  process.env.OVERDECK_HOME = path.join(dir, '.overdeck');
  return { home: dir };
});

vi.mock('../../../../lib/costs/litellm-prices.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/costs/litellm-prices.js')>()),
  ensureLiteLlmPrices: vi.fn(async () => undefined),
}));

import { NO_LOSS_MATRIX } from '../../../../../tests/unit/lib/overdeck/no-loss-matrix.js';
import { requiredScopeFor } from '../../route-scopes.js';

const FIXTURE = join(import.meta.dirname, '../../../../../tests/fixtures/usage/events.jsonl');
const FIXTURE_ANCHOR = Date.parse('2026-12-05T12:00:00.000Z');
const archive = join(home, '.overdeck', 'costs', 'events.jsonl');

function writeShiftedArchive(now: number): void {
  const shift = now - 6 * 60 * 60 * 1000 - FIXTURE_ANCHOR;
  const lines = readFileSync(FIXTURE, 'utf8').trim().split('\n').map((line) => {
    const event = JSON.parse(line) as { ts?: string };
    if (event.ts) event.ts = new Date(Date.parse(event.ts) + shift).toISOString();
    return JSON.stringify(event);
  });
  mkdirSync(join(home, '.overdeck', 'costs'), { recursive: true });
  writeFileSync(archive, lines.join('\n') + '\n');
}

async function get(layer: Layer.Layer<never, never, never>, path: string): Promise<{ status: number; body: any }> {
  const req = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`));
  const response = await Effect.runPromise(
    Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(layer as never), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, req))),
  );
  const text = new TextDecoder().decode((response.body as { body?: Uint8Array }).body ?? new Uint8Array());
  return { status: response.status, body: text ? JSON.parse(text) : null };
}

const usage = async (path: string) => get((await import('../usage.js')).usageRouteLayer as never, path);
const costs = async (path: string) => get((await import('../costs.js')).costsRouteLayer as never, path);

beforeAll(() => {
  writeShiftedArchive(Date.now());
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('GET /api/usage/spend', () => {
  it('answers every section and its 7d and 30d totals equal the cost summary', async () => {
    const summary = (await costs('/api/costs/summary')).body;
    const week = await usage('/api/usage/spend?period=7d');
    expect(week.status).toBe(200);
    for (const key of ['totals', 'series', 'shares', 'heatmap', 'cache', 'breakdowns', 'sessions', 'stats', 'models', 'providers']) {
      expect(week.body).toHaveProperty(key);
    }
    expect(Object.keys(week.body.breakdowns).sort()).toEqual(['bucket', 'issue', 'model', 'project']);
    expect(week.body.totals.cost).toBeCloseTo(summary.week.totalCost, 9);
    expect(week.body.providers).toEqual(['anthropic', 'custom', 'openai']);
    expect(week.body.heatmap.days).toHaveLength(42);

    const month = await usage('/api/usage/spend?period=30d');
    expect(month.body.totals.cost).toBeCloseTo(summary.month.totalCost, 9);
    // The first test imports both route modules cold, which can pass 5 s on a loaded host.
  }, 30_000);

  it("period=today has the total of the cost summary's today", async () => {
    const summary = (await costs('/api/costs/summary')).body;
    const today = await usage('/api/usage/spend?period=today');
    expect(today.status).toBe(200);
    expect(today.body.period).toBe('today');
    expect(today.body.totals.cost).toBeCloseTo(summary.today.totalCost, 9);
    expect(today.body.totals.events).toBe(summary.today.entryCount);
  }, 30_000);

  it('today leaves out the hour part before a local midnight at half past', async () => {
    const { buildUsageSpend } = await import('../../services/usage-spend.js');
    const { createUsageLedger } = await import('../../services/usage-ledger.js');
    const file = join(home, 'half-hour.jsonl');
    const event = (ts: string, provider: string, cost: number) => JSON.stringify({
      ts, type: 'cost', agentId: 'agent-pan-7', issueId: 'PAN-7', sessionId: 's-1', provider, model: 'future-model', input: 1, output: 1, cacheRead: 0, cacheWrite: 0, cost,
    });
    // Midnight in India is 18:30 UTC.
    writeFileSync(file, `${event('2026-12-28T18:20:00.000Z', 'openai', 8)}\n${event('2026-12-28T18:40:00.000Z', 'anthropic', 2)}\n`);
    const originalTz = process.env.TZ;
    process.env.TZ = 'Asia/Kolkata';
    try {
      const now = () => Date.parse('2026-12-29T01:00:00.000Z');
      const ledger = createUsageLedger({ file, now });
      const today = await buildUsageSpend('today', [], {
        ledger: () => ledger, now, lookup: () => () => null,
        projects: async () => ({ prefixToProject: new Map(), sessionToProject: new Map() }),
      });
      expect(today.totals.cost).toBeCloseTo(2, 9);
      expect(today.providers).toEqual(['anthropic']);
      expect(today.series.reduce((sum, bucket) => sum + bucket.total.cost, 0)).toBeCloseTo(2, 9);
      expect(today.models['future-model']!.daily).toHaveLength(8);
    } finally {
      if (originalTz === undefined) delete process.env.TZ;
      else process.env.TZ = originalTz;
    }
  }, 30_000);

  it('defaults to 30d and rejects an unknown period', async () => {
    expect((await usage('/api/usage/spend')).body.period).toBe('30d');
    const bad = await usage('/api/usage/spend?period=2w');
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ error: 'period must be today, 24h, 7d, 30d or 90d' });
  });

  it('filters by provider but still lists every provider seen', async () => {
    const all = (await usage('/api/usage/spend?period=30d')).body;
    const openai = (await usage('/api/usage/spend?period=30d&providers=openai')).body;
    expect(openai.providers).toEqual(all.providers);
    expect(openai.breakdowns.model.map((row: { model: string }) => row.model)).toEqual(['gpt-5.5']);
    expect(openai.totals.cost).toBeLessThan(all.totals.cost);
    expect(openai.totals.cost).toBeGreaterThan(0);
  });
});

describe('GET /api/usage/window-issues', () => {
  it('ranks issues by cost among rows with the listed account keys after since', async () => {
    const since = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000).toISOString();
    const result = await usage(`/api/usage/window-issues?accountKeys=claude:native&since=${since}`);
    expect(result.status).toBe(200);
    // Only PAN-101 has claude:native rows in the fixture.
    expect(result.body.issues.map((issue: { issueId: string }) => issue.issueId)).toEqual(['PAN-101']);

    const both = await usage(`/api/usage/window-issues?accountKeys=claude:native,claude:pool&since=${since}`);
    const costs = both.body.issues.map((issue: { cost: number }) => issue.cost);
    expect(both.body.issues.map((issue: { issueId: string }) => issue.issueId).sort()).toEqual(['PAN-101', 'PAN-102']);
    expect([...costs].sort((a, b) => b - a)).toEqual(costs);
  });

  it('rejects a missing accountKeys or an unparseable since', async () => {
    expect((await usage('/api/usage/window-issues?since=2026-12-01T00:00:00Z')).status).toBe(400);
    expect((await usage('/api/usage/window-issues?accountKeys=api&since=yesterday')).status).toBe(400);
  });
});

describe('usage route registration', () => {
  it('requires read:costs and has READ no-loss rows', () => {
    for (const path of ['/api/usage/spend', '/api/usage/window-issues']) {
      expect(requiredScopeFor('GET', path)).toBe('read:costs');
      expect(NO_LOSS_MATRIX.find((row) => row.surface === `GET ${path}`)?.disposition).toBe('READ');
    }
  });
});
