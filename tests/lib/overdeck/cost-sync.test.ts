import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  insertCostEvent,
  getTodayCost,
  getTodayCostSummary,
  TODAY_TOP_AGENTS_SQL,
  TODAY_TOP_ISSUES_SQL,
  getCostsByIssue,
  getCostsByIssueFullScan,
  COST_ISSUE_ROLLUP_READ_SQL,
  getCostForIssueAggregate,
  getIssueTotalCost,
  getAgentCostStats,
  getEffortRollup,
  getIssueSessionCosts,
} from '../../../src/lib/overdeck/cost-sync.js';
import { buildAgentStatsSnapshot } from '../../../src/dashboard/server/routes/resources/agents-stats.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../src/lib/overdeck/infra.js';
import type { CostEvent } from '../../../src/lib/costs/events.js';
import type { IssueAggregate } from '../../../src/lib/overdeck/cost-sync.js';

let originalOverdeckHome: string | undefined;
let testHome: string;

beforeEach(() => {
  originalOverdeckHome = process.env.OVERDECK_HOME;
  testHome = join(tmpdir(), `pan-1688-cost-sync-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testHome, { recursive: true });
  process.env.OVERDECK_HOME = testHome;
});

afterEach(() => {
  closeOverdeckDatabase();
  if (originalOverdeckHome === undefined) {
    delete process.env.OVERDECK_HOME;
  } else {
    process.env.OVERDECK_HOME = originalOverdeckHome;
  }
  rmSync(testHome, { recursive: true, force: true });
});

function costEvent(overrides: Partial<CostEvent> = {}): CostEvent {
  return {
    ts: '2026-06-25T12:00:00.000Z',
    input: 100,
    output: 50,
    cacheRead: 0,
    cacheWrite: 0,
    cost: 0.25,
    provider: 'openai',
    model: 'gpt-test',
    requestId: `req-${Math.random().toString(36).slice(2)}`,
    ...overrides,
  };
}

describe('insertCostEvent effort column (PAN-4259)', () => {
  it('persists effort and leaves legacy rows NULL', () => {
    insertCostEvent(costEvent({ requestId: 'with-effort', effort: 'high' }));
    insertCostEvent(costEvent({ requestId: 'without-effort' }));

    const db = getOverdeckDatabase();
    expect(
      db.prepare('SELECT effort FROM cost_events ORDER BY id').all<{ effort: string | null }>()
        .map((row) => row.effort),
    ).toEqual(['high', null]);
  });
});

describe('getEffortRollup (PAN-4259)', () => {
  it('returns one bucket per effort level', () => {
    insertCostEvent(costEvent({ requestId: 'r-low', effort: 'low' }));
    insertCostEvent(costEvent({ requestId: 'r-medium', effort: 'medium' }));
    insertCostEvent(costEvent({ requestId: 'r-high-1', effort: 'high' }));
    insertCostEvent(costEvent({ requestId: 'r-high-2', effort: 'high' }));
    insertCostEvent(costEvent({ requestId: 'r-xhigh', effort: 'xhigh' }));
    insertCostEvent(costEvent({ requestId: 'r-max', effort: 'max' }));
    insertCostEvent(costEvent({ requestId: 'r-none-1' }));
    insertCostEvent(costEvent({ requestId: 'r-none-2' }));

    const rows = getEffortRollup();
    expect(rows.map((r) => r.effort)).toEqual(['low', 'medium', 'high', 'xhigh', 'max', 'unrecorded']);
    expect(rows.find((r) => r.effort === 'high')?.calls).toBe(2);
    expect(rows.find((r) => r.effort === 'unrecorded')?.calls).toBe(2);
  });

  it('filters by issue', () => {
    insertCostEvent(costEvent({ requestId: 'r-pan-1', issueId: 'PAN-1', effort: 'high' }));
    insertCostEvent(costEvent({ requestId: 'r-pan-2', issueId: 'PAN-2', effort: 'high' }));

    const rows = getEffortRollup('PAN-1');
    expect(rows).toEqual([expect.objectContaining({ effort: 'high', calls: 1 })]);
  });
});

describe('getTodayCost', () => {
  it('sums cost_events from UTC midnight only', () => {
    insertCostEvent(costEvent({
      ts: '2026-06-24T23:59:59.999Z',
      cost: 99,
      requestId: 'previous-day',
    }));
    insertCostEvent(costEvent({
      ts: '2026-06-25T00:00:00.000Z',
      cost: 0.4,
      requestId: 'midnight',
    }));
    insertCostEvent(costEvent({
      ts: '2026-06-25T18:30:00.000Z',
      cost: 1.1,
      requestId: 'same-day',
    }));

    expect(getTodayCost(new Date('2026-06-25T23:59:00.000Z'))).toBeCloseTo(1.5, 8);
  });
});

describe('getTodayCostSummary (PAN-4052)', () => {
  it('derives the Metrics daily total and top spenders from today\'s cost_events', () => {
    insertCostEvent(costEvent({ ts: '2026-06-24T23:00:00.000Z', cost: 50, agentId: 'agent-old', issueId: 'PAN-1', requestId: 'yesterday' }));
    insertCostEvent(costEvent({ ts: '2026-06-25T01:00:00.000Z', cost: 1, agentId: 'agent-a', issueId: 'pan-2', requestId: 't1' }));
    insertCostEvent(costEvent({ ts: '2026-06-25T02:00:00.000Z', cost: 2, agentId: 'agent-a', issueId: 'PAN-2', requestId: 't2' }));
    insertCostEvent(costEvent({ ts: '2026-06-25T03:00:00.000Z', cost: 5, agentId: 'agent-b', issueId: 'PAN-3', requestId: 't3' }));
    insertCostEvent(costEvent({ ts: '2026-06-25T04:00:00.000Z', cost: 0.5, requestId: 't4' }));

    const summary = getTodayCostSummary(new Date('2026-06-25T20:00:00.000Z'));

    expect(summary.dailyTotal).toBeCloseTo(8.5, 8);
    expect(summary.topAgents).toEqual([
      { agentId: 'agent-b', cost: 5 },
      { agentId: 'agent-a', cost: 3 },
    ]);
    expect(summary.topIssues).toEqual([
      { issueId: 'PAN-3', cost: 5 },
      { issueId: 'PAN-2', cost: 3 },
    ]);
  });

  it('caps each ranking at the limit', () => {
    for (let i = 1; i <= 4; i++) {
      insertCostEvent(costEvent({ ts: '2026-06-25T05:00:00.000Z', cost: i, agentId: `agent-${i}`, requestId: `cap-${i}` }));
    }
    const summary = getTodayCostSummary(new Date('2026-06-25T20:00:00.000Z'), 2);
    expect(summary.topAgents.map((a) => a.agentId)).toEqual(['agent-4', 'agent-3']);
  });

  /** The same summary added up in JavaScript from every row, with no index involved. */
  function summaryFromFullScan(now: Date, limit = 10) {
    const day = now.toISOString().slice(0, 10);
    const rows = (getOverdeckDatabase().prepare('SELECT ts, agent_id, issue_id, cost FROM cost_events NOT INDEXED').all() as Array<{
      ts: number; agent_id: string | null; issue_id: string | null; cost: number;
    }>).filter((row) => new Date(row.ts).toISOString().slice(0, 10) >= day);
    const top = (key: (row: (typeof rows)[number]) => string | null | undefined) => {
      const sums = new Map<string, number>();
      for (const row of rows) {
        const id = key(row);
        if (id) sums.set(id, (sums.get(id) ?? 0) + row.cost);
      }
      return [...sums].sort(([a, x], [b, y]) => y - x || (a < b ? -1 : 1)).slice(0, limit);
    };
    return {
      dailyTotal: rows.reduce((sum, row) => sum + row.cost, 0),
      topAgents: top((row) => row.agent_id).map(([agentId, cost]) => ({ agentId, cost })),
      topIssues: top((row) => row.issue_id?.toUpperCase()).map(([issueId, cost]) => ({ issueId, cost })),
    };
  }

  it('equals a full scan across a day change, with late rows and equal costs (PAN-7176)', () => {
    const rows: Array<[ts: string, cost: number, agentId?: string, issueId?: string]> = [
      ['2026-06-24T00:00:00.000Z', 4, 'agent-a', 'PAN-1'],
      ['2026-06-24T23:59:59.999Z', 8, 'agent-b', 'pan-2'],
      ['2026-06-25T00:00:00.000Z', 2, 'agent-c', 'PAN-2'],
      ['2026-06-25T00:00:00.001Z', 1, 'agent-a', 'pan-2'],
      ['2026-06-25T10:00:00.000Z', 1, 'agent-a', 'PAN-1'],
      ['2026-06-25T10:00:01.000Z', 16, undefined, 'PAN-4'],
      ['2026-06-25T10:00:02.000Z', 32, 'agent-d', undefined],
      ['2026-06-25T10:00:03.000Z', 64, '', ''],
      // Written last, but for the day before.
      ['2026-06-24T12:00:00.000Z', 128, 'agent-c', 'PAN-3'],
    ];
    rows.forEach(([ts, cost, agentId, issueId], i) =>
      insertCostEvent(costEvent({ ts, cost, agentId, issueId, requestId: `scan-${i}` })));

    for (const now of ['2026-06-24T23:59:59.999Z', '2026-06-25T00:00:00.000Z', '2026-06-25T20:00:00.000Z', '2026-06-26T00:00:00.000Z']) {
      expect(getTodayCostSummary(new Date(now)), now).toEqual(summaryFromFullScan(new Date(now)));
      expect(getTodayCostSummary(new Date(now), 2), `${now}, limit 2`).toEqual(summaryFromFullScan(new Date(now), 2));
    }
    // agent-a and agent-c cost the same on the 25th.
    expect(getTodayCostSummary(new Date('2026-06-25T20:00:00.000Z')).topAgents).toEqual([
      { agentId: 'agent-d', cost: 32 }, { agentId: 'agent-a', cost: 2 }, { agentId: 'agent-c', cost: 2 },
    ]);
  });

  it('is empty for an empty table (PAN-7176)', () => {
    expect(getTodayCostSummary(new Date('2026-06-25T20:00:00.000Z'))).toEqual({ dailyTotal: 0, topAgents: [], topIssues: [] });
  });

  it.each([
    ['agents', TODAY_TOP_AGENTS_SQL],
    ['issues', TODAY_TOP_ISSUES_SQL],
  ])('reads only the rows of the day for the top %s (PAN-7176)', (_name, sql) => {
    const plan = (getOverdeckDatabase().prepare(`EXPLAIN QUERY PLAN ${sql}`).all(0, 10) as Array<{ detail: string }>)
      .map((step) => step.detail);
    expect(plan[0]).toBe('SEARCH cost_events USING INDEX cost_ts_idx (ts>?)');
  });
});

describe('getIssueTotalCost (PAN-7176)', () => {
  it('equals the total of the full aggregate, for any case of the id, and is null without events', () => {
    insertCostEvent(costEvent({ issueId: 'pan-42', model: 'a', cost: 1.5, requestId: 'x1' }));
    insertCostEvent(costEvent({ issueId: 'PAN-42', model: 'b', provider: 'openai', cost: 2, requestId: 'x2' }));
    insertCostEvent(costEvent({ issueId: 'PAN-43', cost: 0, requestId: 'x3' }));

    for (const id of ['PAN-42', 'pan-42', 'PAN-43', 'PAN-44']) {
      expect(getIssueTotalCost(id), id).toEqual(getCostForIssueAggregate(id)?.totalCost ?? null);
    }
    expect(getIssueTotalCost('PAN-42')).toBeCloseTo(3.5, 8);
    expect(getIssueTotalCost('PAN-43')).toBe(0);
    expect(getIssueTotalCost('PAN-44')).toBeNull();
  });
});

describe('getCostsByIssue', () => {
  it('aggregates totals with per-model and per-stage breakdowns, case-folding issue ids (PAN-472)', () => {
    insertCostEvent(costEvent({
      issueId: 'pan-9', sessionType: 'work', model: 'gpt-test', cost: 1,
      input: 100, output: 50, requestId: 'a1',
    }));
    insertCostEvent(costEvent({
      issueId: 'PAN-9', sessionType: 'work', model: 'gpt-test', cost: 2,
      input: 200, output: 100, requestId: 'a2',
    }));
    insertCostEvent(costEvent({
      issueId: 'PAN-9', sessionType: 'review', model: 'claude-test', cost: 4,
      input: 10, output: 5, requestId: 'a3',
    }));
    insertCostEvent(costEvent({
      issueId: 'PAN-10', sessionType: 'planning', model: 'gpt-test', cost: 8,
      input: 1, output: 1, requestId: 'b1',
    }));

    const result = getCostsByIssue();

    // 'pan-9' and 'PAN-9' fold into one issue.
    expect(Object.keys(result).sort()).toEqual(['PAN-10', 'PAN-9']);
    expect(result['PAN-9'].totalCost).toBeCloseTo(7, 8);
    expect(result['PAN-9'].inputTokens).toBe(310);
    expect(result['PAN-9'].outputTokens).toBe(155);
    expect(result['PAN-9'].models['gpt-test']).toEqual({ cost: 3, calls: 2, tokens: 450 });
    expect(result['PAN-9'].models['claude-test']).toEqual({ cost: 4, calls: 1, tokens: 15 });
    expect(result['PAN-9'].stages['work']).toEqual({ cost: 3, calls: 2, tokens: 450 });
    expect(result['PAN-9'].stages['review']).toEqual({ cost: 4, calls: 1, tokens: 15 });
    expect(result['PAN-10'].totalCost).toBeCloseTo(8, 8);
    expect(result['PAN-10'].models['gpt-test']).toEqual({ cost: 8, calls: 1, tokens: 2 });
    expect(result['PAN-10'].stages['planning']).toEqual({ cost: 8, calls: 1, tokens: 2 });
  });

  it('returns provider totals that sum to the issue total', () => {
    insertCostEvent(costEvent({
      issueId: 'pan-42', provider: 'openai', sessionType: 'work', model: 'gpt-test', cost: 1.25,
      input: 100, output: 50, requestId: 'provider-openai',
    }));
    insertCostEvent(costEvent({
      issueId: 'PAN-42', provider: 'anthropic', sessionType: 'review', model: 'claude-test', cost: 2.75,
      input: 200, output: 100, requestId: 'provider-anthropic',
    }));
    insertRawCostEventWithNullProvider({
      issueId: 'PAN-42',
      cost: 0.5,
      requestId: 'provider-null',
    });

    const result = getCostForIssueAggregate('pan-42');

    expect(result).not.toBeNull();
    expect(result!.totalCost).toBeCloseTo(4.5, 8);
    expect(result!.providers).toEqual({
      anthropic: 2.75,
      openai: 1.25,
      unknown: 0.5,
    });
    expect(Object.values(result!.providers).reduce((sum, cost) => sum + cost, 0)).toBeCloseTo(result!.totalCost, 8);
    expect(Object.values(result!.models).reduce((sum, model) => sum + model.cost, 0)).toBeCloseTo(result!.totalCost, 8);
  });
});

describe('getCostForIssueAggregate unknownCacheWrite (PAN-7459)', () => {
  it('sums the cache writes of priced Claude rows whose duration is not recorded', () => {
    const claude = { issueId: 'PAN-7', provider: 'anthropic', cacheWrite: 100 };
    insertCostEvent(costEvent({ ...claude }));
    insertCostEvent(costEvent({ ...claude, cacheWrite: 10, source: 'reconciler:/x.jsonl' }));
    insertCostEvent(costEvent({ ...claude, cacheWrite1h: 0 }));
    insertCostEvent(costEvent({ ...claude, cost: 0 }));
    insertCostEvent(costEvent({ ...claude, provider: 'openai' }));
    insertCostEvent(costEvent({ ...claude, source: 'background:conversationTitles' }));
    expect(getCostForIssueAggregate('PAN-7')!.unknownCacheWrite).toBe(110);
  });
});

const ROLLUP_ISSUES = [null, 'pan-1', 'PAN-1', 'PAN-2', 'pan-3', 'UNKNOWN'] as const;
const ROLLUP_STAGES = ['work', 'review', 'planning'] as const;
const ROLLUP_MODELS = ['model-a', 'model-b', 'unknown'] as const;

function seedRollupRows(count: number, offset: number, issues: ReadonlyArray<string | null> = ROLLUP_ISSUES): void {
  const insert = getOverdeckDatabase().prepare(
    `INSERT INTO cost_events (
      ts, issue_id, session_type, provider, model, input, output, cache_read, cache_write, cost, request_id
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (let i = offset; i < offset + count; i += 1) {
    insert.run(
      1_700_000_000_000 + i * 1000,
      issues[i % issues.length],
      ROLLUP_STAGES[i % ROLLUP_STAGES.length],
      i % 5 === 0 ? null : 'anthropic',
      ROLLUP_MODELS[i % ROLLUP_MODELS.length],
      i * 3, i * 2, i, i % 7,
      0.1 * i,
      `rollup-${i}`,
    );
  }
}

function expectAggregateEqual(actual: Record<string, IssueAggregate>, expected: Record<string, IssueAggregate>): void {
  expect(Object.keys(actual).sort()).toEqual(Object.keys(expected).sort());
  for (const [key, want] of Object.entries(expected)) {
    const got = actual[key]!;
    const { totalCost, models, stages, providers, ...rest } = got;
    const { totalCost: wantTotal, models: wantModels, stages: wantStages, providers: wantProviders, ...wantRest } = want;
    expect(rest).toEqual(wantRest);
    expect(totalCost).toBeCloseTo(wantTotal, 6);
    for (const [breakdown, wantBreakdown] of [[models, wantModels], [stages, wantStages]] as const) {
      expect(Object.keys(breakdown).sort()).toEqual(Object.keys(wantBreakdown).sort());
      for (const [name, { cost, ...counts }] of Object.entries(wantBreakdown)) {
        expect({ calls: breakdown[name]!.calls, tokens: breakdown[name]!.tokens }).toEqual(counts);
        expect(breakdown[name]!.cost).toBeCloseTo(cost, 6);
      }
    }
    expect(Object.keys(providers).sort()).toEqual(Object.keys(wantProviders).sort());
    for (const [name, cost] of Object.entries(wantProviders)) expect(providers[name]).toBeCloseTo(cost, 6);
  }
}

describe('getCostsByIssue rollup (PAN-4724)', () => {
  it('equals the full-scan aggregate', () => {
    seedRollupRows(200, 1);

    const rollup = getCostsByIssue();
    expectAggregateEqual(rollup, getCostsByIssueFullScan());
    expect(Object.keys(rollup)).toContain('null');
    expect(Object.keys(rollup)).toContain('PAN-1');
  });

  it('stays equal after further inserts', () => {
    seedRollupRows(200, 1);
    expectAggregateEqual(getCostsByIssue(), getCostsByIssueFullScan());

    seedRollupRows(50, 201, ['PAN-NEW', null, 'pan-2', 'PAN-1']);

    const rollup = getCostsByIssue();
    expect(Object.keys(rollup)).toContain('PAN-NEW');
    expectAggregateEqual(rollup, getCostsByIssueFullScan());
  });

  it('never reads cost_events', () => {
    const db = getOverdeckDatabase();
    for (const sql of Object.values(COST_ISSUE_ROLLUP_READ_SQL)) {
      const plan = db.prepare(`EXPLAIN QUERY PLAN ${sql}`).all<{ detail: string }>().map((row) => row.detail).join('\n');
      expect(plan).toContain('cost_issue_rollup');
      expect(plan).not.toContain('cost_events');
    }
  });
});

function insertRawCostEventWithNullProvider(input: { issueId: string; cost: number; requestId: string }): void {
  getOverdeckDatabase()
    .prepare(
      `INSERT INTO cost_events (
        ts, agent_id, issue_id, session_type, provider, model,
        input, output, cache_read, cache_write, cost, request_id, source_file, session_id
      )
      VALUES (?, 'agent-pan-42', ?, 'work', NULL, 'unknown-provider-model', 10, 5, 0, 0, ?, ?, NULL, 'session-provider-null')`,
    )
    .run(Date.parse('2026-06-25T12:00:00.000Z'), input.issueId, input.cost, input.requestId);
}

describe('agent resource cost aggregates', () => {
  it('sums the burn window, hypothetical rate and total per agent with grouped SQL', () => {
    const nowMs = Date.parse('2026-06-25T12:00:00.000Z');
    // Rows on both sides of the 30-minute burn window, a future row, subscription-covered
    // rows (hypothetical rate only), a zero-cost agent and an unrelated agent.
    const fixtures = [
      { agentId: 'agent-a', ageMs: 30 * 60_000 + 1, cost: 1 },
      { agentId: 'agent-a', ageMs: 30 * 60_000, cost: 0.5 },
      { agentId: 'agent-a', ageMs: 60_000, cost: 0.256 },
      { agentId: 'agent-a', ageMs: -60_000, cost: 0.2 },
      { agentId: 'agent-a', ageMs: 30 * 60_000 + 1, cost: 5, source: 'subscription-covered' },
      { agentId: 'agent-a', ageMs: 30 * 60_000, cost: 0.125, source: 'subscription-covered' },
      { agentId: 'agent-b', ageMs: 60_000, cost: 0 },
      { agentId: 'unrelated', ageMs: 60_000, cost: 90 },
    ];
    fixtures.forEach((fixture, index) => insertCostEvent(costEvent({
      ...fixture, ts: new Date(nowMs - fixture.ageMs).toISOString(), requestId: `agent-aggregate-${index}`,
    })));
    const agentIds = ['agent-a', 'agent-b', 'agent-empty'];
    const aggregates = getAgentCostStats({ agentIds, nowMs });

    expect(new Map(aggregates).get('agent-a')).toEqual({
      burnUsdPerHour: 1.91, hypotheticalUsdPerHour: 0.25, totalUsd: 1.96,
    });
    expect(aggregates).toHaveLength(2);

    // The resources snapshot built from these aggregates omits a zero hypothetical rate.
    const snapshot = buildAgentStatsSnapshot({
      nowMs,
      agents: agentIds.map(id => ({ id, issueId: 'PAN-1', role: 'work' as const, model: 'fixture',
        status: 'running' as const, startedAt: new Date(nowMs - 3_600_000).toISOString() })),
      sessionRoots: [{ agentId: 'agent-a', rootPid: 123 }],
      processes: [{ pid: 123, ppid: 1, cpuPercent: 1.5, rssBytes: 1024 }],
      costStatsByAgent: new Map(aggregates),
    });
    expect(snapshot.agents[1]).not.toHaveProperty('hypotheticalUsdPerHour');
  });

  it('returns no aggregates for an empty fleet or missing ledger history', () => {
    expect(getAgentCostStats({ agentIds: [], nowMs: 0 })).toEqual([]);
    expect(getAgentCostStats({ agentIds: ['missing'], nowMs: 0 })).toEqual([]);
  });

  it('rounds SQLite sums at half-cent boundaries without the old JS accumulation error', () => {
    [1, 0.5, 0.255, 0.2].forEach((cost, index) => insertCostEvent(costEvent({
      agentId: 'agent-rounding', cost, requestId: `rounding-${index}`,
    })));
    expect(new Map(getAgentCostStats({ agentIds: ['agent-rounding'], nowMs: Date.now() }))
      .get('agent-rounding')?.totalUsd).toBe(1.96);
  });
});

describe('getIssueSessionCosts (PAN-7320)', () => {
  const FIRST = '0f4c1a52-1d7e-4a52-9a1c-6f2b7d9e0a11';
  const SECOND = '7b9d2c30-5e6f-4b0a-8c3d-2a1f9e8d7c22';

  it('sums each session of each agent, highest cost first, whatever the case of the issue id', () => {
    const base = { issueId: 'PAN-1', agentId: 'agent-pan-1' };
    insertCostEvent(costEvent({ ...base, sessionId: FIRST, cost: 0.25 }));
    insertCostEvent(costEvent({ ...base, sessionId: SECOND, cost: 1 }));
    insertCostEvent(costEvent({ ...base, sessionId: SECOND, cost: 0.5, cacheRead: 10, cacheWrite: 5 }));
    insertCostEvent(costEvent({ issueId: 'PAN-2', agentId: 'agent-pan-2', sessionId: FIRST, cost: 9 }));

    expect(getIssueSessionCosts('pan-1')).toEqual([
      { sessionId: SECOND, agentId: 'agent-pan-1', cost: 1.5, tokenCount: 315 },
      { sessionId: FIRST, agentId: 'agent-pan-1', cost: 0.25, tokenCount: 150 },
    ]);
  });

  it('leaves out memory-extraction rows and rows without a session, and keeps a session without an agent', () => {
    insertCostEvent(costEvent({ issueId: 'PAN-1', agentId: FIRST, sessionId: FIRST }));
    insertCostEvent(costEvent({ issueId: 'PAN-1', agentId: 'agent-pan-1' }));
    insertCostEvent(costEvent({ issueId: 'PAN-1', sessionId: SECOND, cost: 0.75 }));

    expect(getIssueSessionCosts('PAN-1')).toEqual([
      { sessionId: SECOND, agentId: null, cost: 0.75, tokenCount: 150 },
    ]);
  });
});
