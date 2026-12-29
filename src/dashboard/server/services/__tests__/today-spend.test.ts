/** PAN-7871 WI-1: today's spend by agent, conversation and issue, from the ledger the cost summary reads. */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Effect, type Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { home } = await vi.hoisted(async () => {
  const fs = await import('node:fs');
  const os = await import('node:os');
  const path = await import('node:path');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pan-7871-today-spend-'));
  process.env.HOME = dir;
  process.env.OVERDECK_HOME = path.join(dir, '.overdeck');
  return { home: dir };
});

vi.mock('../../../../lib/costs/litellm-prices.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/costs/litellm-prices.js')>()),
  ensureLiteLlmPrices: vi.fn(async () => undefined),
}));
vi.mock('../cloister-control-surface.js', () => ({
  readDurableCloisterStatus: async () => ({ summary: { total: 0, active: 0, warning: 0 }, agentsNeedingAttention: [] }),
}));
vi.mock('../backend-inventory.js', () => ({ getBackendPanes: async () => [] }));

import { buildCostSummary } from '../cost-summary.js';
import { buildBucketSpend, buildTodaySpend, type TodaySpendDeps } from '../today-spend.js';
import { createUsageLedger } from '../usage-ledger.js';

const archive = join(home, '.overdeck', 'costs', 'events.jsonl');
/** 20:00 on 2026-12-28 in New York, when UTC is already the 29th. */
const NOW = Date.parse('2026-12-29T01:00:00.000Z');
const originalTz = process.env.TZ;

interface Event { ts: string; agentId?: string; issueId?: string; sessionId?: string; cost: number }

function writeEvents(events: readonly Event[]): void {
  mkdirSync(join(home, '.overdeck', 'costs'), { recursive: true });
  writeFileSync(archive, events.map((event) => `${JSON.stringify({
    type: 'cost', provider: 'anthropic', model: 'claude-sonnet-4-6', input: 10, output: 5, cacheRead: 0, cacheWrite: 0, ...event,
  })}\n`).join(''));
}

const CONVERSATIONS: Record<string, string> = {
  's-research': 'research', 's-research-2': 'research', 's-chat': 'chat', 's-flywheel': 'conv-flywheel',
  's-review': 'agent-pan-7-review', 's-on-issue': 'helper-talk',
};
const TITLES: Record<string, string> = { research: 'Compare the voice models' };

const EVENTS: readonly Event[] = [
  // 23:30 on the 27th in New York.
  { ts: '2026-12-28T04:30:00.000Z', agentId: 'agent-pan-7', issueId: 'PAN-7', sessionId: 's-old', cost: 100 },
  { ts: '2026-12-28T05:00:00.000Z', agentId: 'agent-pan-7', issueId: 'pan-7', sessionId: 's-1', cost: 4 },
  { ts: '2026-12-28T15:00:00.000Z', agentId: 'agent-pan-7', issueId: 'PAN-7', sessionId: 's-2', cost: 3 },
  { ts: '2026-12-29T00:30:00.000Z', agentId: 'planning-pan-8', issueId: 'PAN-8', sessionId: 's-3', cost: 2 },
  { ts: '2026-12-28T16:00:00.000Z', agentId: 'conv-research', issueId: 'UNKNOWN', sessionId: 's-research', cost: 5 },
  { ts: '2026-12-28T17:00:00.000Z', agentId: 'conv-research', issueId: 'CONVERSATIONS', sessionId: 's-research-2', cost: 1 },
  { ts: '2026-12-28T17:10:00.000Z', agentId: 'conv-chat', issueId: 'UNKNOWN', sessionId: 's-chat', cost: 0.5 },
  { ts: '2026-12-28T17:20:00.000Z', agentId: 'conv-flywheel', issueId: 'UNKNOWN', sessionId: 's-flywheel', cost: 0.75 },
  { ts: '2026-12-28T17:30:00.000Z', issueId: 'UNKNOWN', sessionId: 's-lost', cost: 0.25 },
  { ts: '2026-12-28T17:40:00.000Z', agentId: 'main-cli', issueId: 'PAN-7', sessionId: 's-review', cost: 0.2 },
  { ts: '2026-12-28T17:50:00.000Z', agentId: 'conv-helper-talk', issueId: 'PAN-8', sessionId: 's-on-issue', cost: 0.1 },
];
const TODAY_TOTAL = 16.8;

function deps(now = NOW): TodaySpendDeps {
  const ledger = createUsageLedger({ file: archive, now: () => now });
  return {
    ledger: () => ledger,
    now: () => now,
    lookup: () => ({ sessionId }) => {
      const name = CONVERSATIONS[sessionId ?? ''];
      return name ? { name } : null;
    },
    title: (name) => TITLES[name] ?? null,
  };
}

const summaryOf = (now = NOW) => buildCostSummary(null, {
  ledger: deps(now).ledger, now: () => now, sessions: async () => new Set(), madeUpSince: () => null, doubleCounted: () => null, lateUsage: () => null,
});

beforeEach(() => {
  process.env.TZ = 'America/New_York';
  writeEvents(EVENTS);
});

afterEach(() => {
  if (originalTz === undefined) delete process.env.TZ;
  else process.env.TZ = originalTz;
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
});

describe('buildTodaySpend', () => {
  it('has the same total as buildCostSummary', async () => {
    const { dailyTotal } = await buildTodaySpend(deps());
    expect(dailyTotal).toBeCloseTo((await summaryOf()).today.totalCost, 9);
    expect(dailyTotal).toBeCloseTo(TODAY_TOTAL, 9);
  });

  it('starts at local midnight, also when UTC is already the next day', async () => {
    expect(await buildTodaySpend(deps())).toMatchObject({ dayStart: '2026-12-28T05:00:00.000Z', timeZone: 'America/New_York' });
  });

  it('keeps the first half hour of a day that begins inside a UTC hour', async () => {
    process.env.TZ = 'Asia/Kolkata';
    writeEvents([
      { ts: '2026-12-28T18:20:00.000Z', agentId: 'agent-pan-7', issueId: 'PAN-7', sessionId: 's-1', cost: 8 },
      { ts: '2026-12-28T18:40:00.000Z', agentId: 'agent-pan-7', issueId: 'PAN-7', sessionId: 's-1', cost: 2 },
    ]);
    const spend = await buildTodaySpend(deps());
    expect(spend.dayStart).toBe('2026-12-28T18:30:00.000Z');
    expect(spend.dailyTotal).toBeCloseTo(2, 9);
    expect((await summaryOf()).today.totalCost).toBeCloseTo(2, 9);
  });

  it('puts UNKNOWN rows into their buckets', async () => {
    const { topIssues } = await buildTodaySpend(deps());
    expect(topIssues.map(({ issueId, kind, cost }) => [issueId, kind, Number(cost.toFixed(6))])).toEqual([
      ['PAN-7', 'issue', 7.2],
      ['CONVERSATIONS', 'bucket', 6.5],
      ['PAN-8', 'issue', 2.1],
      ['FLYWHEEL', 'bucket', 0.75],
      ['UNATTRIBUTED', 'bucket', 0.25],
    ]);
  });

  it("joins an agent's sessions in one row", async () => {
    const { topAgents } = await buildTodaySpend(deps());
    expect(topAgents.filter((row) => row.agentId === 'agent-pan-7')).toEqual([
      { agentId: 'agent-pan-7', cost: 7, kind: 'agent', issueId: 'PAN-7', bucket: null, conversation: null },
    ]);
    // A session recorded under another id is the agent its conversation belongs to.
    expect(topAgents.find((row) => row.agentId === 'agent-pan-7-review')).toMatchObject({ kind: 'agent', issueId: 'PAN-7' });
  });

  it('names a conversation with its title', async () => {
    const { topAgents } = await buildTodaySpend(deps());
    expect(topAgents.find((row) => row.agentId === 'research')).toEqual({
      agentId: 'research', cost: 6, kind: 'conversation', issueId: null, bucket: 'CONVERSATIONS',
      conversation: { name: 'research', title: 'Compare the voice models' },
    });
    expect(topAgents.find((row) => row.agentId === 'chat')?.conversation).toEqual({ name: 'chat', title: null });
    expect(topAgents.find((row) => row.agentId === 'helper-talk')).toMatchObject({ kind: 'conversation', issueId: 'PAN-8', bucket: null });
  });

  it('gives a session without agent and conversation its bucket', async () => {
    const { topAgents } = await buildTodaySpend(deps());
    expect(topAgents.at(-3)).toMatchObject({ kind: 'session', issueId: null, bucket: 'UNATTRIBUTED', conversation: null });
  });
});

describe('buildBucketSpend', () => {
  it('the rows of a bucket add up to its row in topIssues', async () => {
    const { topIssues } = await buildTodaySpend(deps());
    for (const bucket of ['CONVERSATIONS', 'FLYWHEEL', 'UNATTRIBUTED'] as const) {
      const spend = await buildBucketSpend(bucket, deps());
      const total = topIssues.find((row) => row.issueId === bucket)?.cost;
      expect(spend.cost).toBeCloseTo(total ?? NaN, 9);
      expect(spend.rows.reduce((sum, row) => sum + row.cost, 0)).toBeCloseTo(total ?? NaN, 9);
      expect(spend.rows.every((row) => row.issueId === null && row.bucket === bucket)).toBe(true);
    }
    expect((await buildBucketSpend('CONVERSATIONS', deps())).rows.map((row) => row.agentId)).toEqual(['research', 'chat']);
  });
});

describe('the routes', () => {
  async function get(layer: Layer.Layer<never, never, never>, path: string): Promise<{ status: number; body: any }> {
    const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`));
    const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(layer as never), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request))));
    return { status: response.status, body: JSON.parse(new TextDecoder().decode((response.body as { body?: Uint8Array }).body)) };
  }

  it('answer one total for today, and the list behind a bucket', async () => {
    const now = Date.now();
    writeEvents([
      { ts: new Date(now).toISOString(), agentId: 'agent-pan-7', issueId: 'PAN-7', sessionId: 's-1', cost: 1.234567 },
      { ts: new Date(now).toISOString(), agentId: 'cli', issueId: 'UNKNOWN', sessionId: 's-lost', cost: 0.5 },
    ]);
    const metrics = (await import('../../routes/metrics.js')).metricsRouteLayer as never;
    const costs = (await import('../../routes/costs.js')).costsRouteLayer as never;

    const today = (await get(costs, '/api/costs/summary')).body.today.totalCost as number;
    const answer = await get(metrics, '/api/metrics/costs');
    const summary = await get(metrics, '/api/metrics/summary');
    expect(today).toBeCloseTo(1.734567, 9);
    expect(answer.body.dailyTotal).toBe(today);
    expect(summary.body.today.totalCost).toBe(today);
    expect(summary.body.topSpenders.issues).toEqual(answer.body.topIssues);
    expect(answer.body).toMatchObject({ dayStart: expect.any(String), timeZone: 'America/New_York' });

    const bucket = await get(metrics, '/api/metrics/costs?bucket=UNATTRIBUTED');
    expect(bucket.body).toMatchObject({ bucket: 'UNATTRIBUTED', cost: 0.5, rows: [{ agentId: 'cli', kind: 'session' }] });
    const unknown = await get(metrics, '/api/metrics/costs?bucket=UNKNOWN');
    expect(unknown).toEqual({ status: 400, body: { error: 'bucket must be CONVERSATIONS, FLYWHEEL or UNATTRIBUTED' } });
    // Both route modules are imported cold here, which can pass 5 s on a loaded host.
  }, 60_000);
});
