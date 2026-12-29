import { describe, expect, it } from 'vitest';

import type { ReadPricing } from '../read-pricing.js';
import { priceRows, type UsageRow } from '../usage-rollup-totals.js';
import {
  byBucket,
  byIssue,
  byModel,
  byProject,
  issuePrefix,
  models,
  sessions,
  stats,
  type ProjectResolver,
  UNATTRIBUTED_PROJECT,
} from '../usage-rollup-breakdowns.js';

const NO_PRICING: ReadPricing = { overrides: {}, litellm: () => null };
const HOUR = 60 * 60 * 1000;
const T10 = Date.parse('2026-12-05T10:00:00.000Z');

function row(overrides: Partial<UsageRow>): UsageRow {
  return {
    hour: T10, provider: 'anthropic', model: 'claude-sonnet-4-6', issueId: 'PAN-1', agentId: 'agent-pan-1', sessionId: 's1',
    accountKey: null, storedPriced: true, advisor: false, cost: 1, input: 100, output: 10, cacheRead: 0, cacheWrite: 0, cacheWrite1h: 0, cacheWriteUnknown: 0, count: 1, firstTs: T10, lastTs: T10,
    ...overrides,
  };
}

const resolver: ProjectResolver = {
  prefixToProject: new Map([['PAN', 'overdeck'], ['MIN', 'myn']]),
  sessionToProject: new Map([['conv-overdeck-chat', 'overdeck']]),
};

const lookup = ({ agentId }: { sessionId?: string | null; agentId?: string | null }) =>
  agentId === 'conv-overdeck-chat' ? { name: 'conv-overdeck-chat' } : agentId === 'conv-flywheel' ? { name: 'conv-flywheel' } : null;

describe('byProject', () => {
  it('adds a conversation session to its project', () => {
    const rows = priceRows([
      row({ issueId: 'PAN-1', cost: 2 }),
      row({ issueId: 'MIN-2', cost: 3 }),
      row({ issueId: 'UNKNOWN', agentId: 'conv-overdeck-chat', sessionId: 'c1', cost: 5 }),
    ], NO_PRICING);
    const projects = byProject(rows, rows, resolver);
    expect(projects.map((project) => [project.project, project.cost, project.weekCost])).toEqual([
      ['overdeck', 7, 7],
      ['myn', 3, 3],
    ]);
    expect(projects[0]!.share).toBeCloseTo(0.7, 10);
    expect(projects.map((project) => project.prefixes)).toEqual([['PAN'], ['MIN']]);
  });

  it('gives a Rally row to the project that has its type as a prefix (PAN-6605)', () => {
    const rows = priceRows([row({ issueId: 'US100', cost: 2 }), row({ issueId: 'DE100', cost: 3 }), row({ issueId: 'MIN-2', cost: 1 })], NO_PRICING);
    const rally: ProjectResolver = { ...resolver, prefixToProject: new Map([['US', 'shop'], ['DE', 'shop'], ['MIN', 'myn']]) };
    expect(byProject(rows, rows, rally).map(({ project, cost }) => [project, cost])).toEqual([['shop', 5], ['myn', 1]]);
    expect(['US100', 'us100', 'PAN-1', 'T2OOSDP-5', 'UNKNOWN', 'US100abc'].map(issuePrefix)).toEqual(['US', 'US', 'PAN', 'T2OOSDP', null, null]);
  });

  it('counts a ticket of a shared prefix for its home, and a homeless one for no project (PAN-7807)', () => {
    const homes: Record<string, string> = { 'ACME-3': 'monolith', 'ACME-6': 'shared-lib' };
    const shared: ProjectResolver = {
      ...resolver,
      shared: { projects: new Map([['ACME', ['monolith', 'shared-lib']]]), homeOf: (issueId) => homes[issueId] ?? null },
    };
    const rows = priceRows([row({ issueId: 'ACME-3', cost: 2 }), row({ issueId: 'ACME-6', cost: 3 }), row({ issueId: 'ACME-7', cost: 1 }), row({ issueId: 'MIN-2', cost: 4 })], NO_PRICING);
    const answer = byProject(rows, rows, shared);
    expect(answer.map(({ project, cost, prefixes }) => [project, cost, prefixes])).toEqual([
      ['myn', 4, ['MIN']], ['shared-lib', 3, ['ACME']], ['monolith', 2, ['ACME']], [UNATTRIBUTED_PROJECT, 1, []],
    ]);
    expect(answer.reduce((sum, { share }) => sum + share, 0)).toBeCloseTo(1);
  });

  it('reports "this week" from the week rows, not the period rows', () => {
    const period = priceRows([row({ cost: 10 })], NO_PRICING);
    const week = priceRows([row({ cost: 4 })], NO_PRICING);
    expect(byProject(period, week, resolver)[0]).toMatchObject({ project: 'overdeck', cost: 10, weekCost: 4 });
  });
});

describe('byModel', () => {
  it('reports the plan share of a model served half by a plan account', () => {
    const rows = priceRows([
      row({ accountKey: 'claude:native', cost: 1 }),
      row({ accountKey: 'api', cost: 1, sessionId: 's2' }),
      row({ model: 'gpt-5.5', provider: 'openai', cost: 6 }),
    ], NO_PRICING);
    const result = byModel(rows);
    expect(result.map((model) => [model.rank, model.model])).toEqual([[1, 'gpt-5.5'], [2, 'claude-sonnet-4-6']]);
    expect(result[1]!.planShare).toBe(0.5);
    expect(result[0]!.share).toBe(0.75);
  });

  it('flags unpriced and inferred models', () => {
    const rows = priceRows([
      row({ model: 'mystery-1', provider: 'custom', storedPriced: false, cost: 0 }),
      row({ model: 'lite-1', provider: 'custom', storedPriced: false, cost: 0 }),
    ], { overrides: {}, litellm: (model) => (model === 'lite-1' ? { input: 1, output: 1 } : null) });
    const result = Object.fromEntries(byModel(rows).map((model) => [model.model, model]));
    expect(result['mystery-1']).toMatchObject({ unpriced: true, inferred: false, unpricedTokens: 110 });
    expect(result['lite-1']).toMatchObject({ unpriced: false, inferred: true });
  });
});

describe('byIssue', () => {
  it('puts UNKNOWN rows of a conversation under Conversations and of the Flywheel under its bucket', () => {
    const rows = priceRows([
      row({ issueId: 'PAN-1', cost: 1 }),
      row({ issueId: 'UNKNOWN', agentId: 'conv-overdeck-chat', sessionId: 'c1', cost: 2 }),
      row({ issueId: 'UNKNOWN', agentId: 'conv-flywheel', sessionId: 'f1', cost: 3 }),
      row({ issueId: 'UNKNOWN', agentId: 'unattributed', sessionId: 'u1', cost: 4 }),
    ], NO_PRICING);
    const issues = byIssue(rows, resolver, lookup);
    expect(issues.map((issue) => [issue.key, issue.label, issue.kind])).toEqual([
      ['UNATTRIBUTED', 'Unattributed', 'bucket'],
      ['FLYWHEEL', 'Flywheel orchestration', 'bucket'],
      ['CONVERSATIONS', 'Conversations', 'bucket'],
      ['PAN-1', 'PAN-1', 'issue'],
    ]);
    expect(issues.find((issue) => issue.key === 'PAN-1')!.project).toBe('overdeck');
  });
});

describe('byBucket', () => {
  it('lists day buckets newest first with a column per provider', () => {
    const now = Date.parse('2026-12-05T12:00:00.000Z');
    const rows = priceRows([row({ cost: 1 }), row({ provider: 'openai', model: 'gpt-5.5', cost: 2 })], NO_PRICING);
    const buckets = byBucket(rows, '7d', now);
    expect(buckets[0]!.start).toBe(Date.parse('2026-12-05T00:00:00.000Z'));
    expect(buckets[0]!.byProvider).toEqual({ anthropic: { cost: 1, tokens: 110 }, openai: { cost: 2, tokens: 110 } });
  });
});

describe('sessions', () => {
  it('returns the 20 most recently active sessions, newest first', () => {
    const rows = priceRows(Array.from({ length: 30 }, (_, i) => row({ sessionId: `s${i}`, lastTs: T10 + i * 1000, firstTs: T10 })), NO_PRICING);
    const result = sessions(rows, resolver);
    expect(result).toHaveLength(20);
    expect(result[0]!.sessionId).toBe('s29');
    expect(result.at(-1)!.sessionId).toBe('s10');
    expect(result[0]).toMatchObject({ project: 'overdeck', topModel: 'claude-sonnet-4-6', events: 1 });
  });
});

describe('stats', () => {
  it('counts gaps of 30 minutes or less as active time', () => {
    const rows = priceRows([
      // session a: 10:00 to 10:20 inside one hour row
      row({ sessionId: 'a', agentId: 'agent-pan-1', firstTs: T10, lastTs: T10 + 20 * 60 * 1000 }),
      // session b: events at 10:00 and 11:00, a 60-minute gap
      row({ sessionId: 'b', agentId: 'conv-x', issueId: 'UNKNOWN', firstTs: T10, lastTs: T10 }),
      row({ sessionId: 'b', agentId: 'conv-x', issueId: 'UNKNOWN', hour: T10 + HOUR, firstTs: T10 + HOUR, lastTs: T10 + HOUR }),
    ], NO_PRICING);
    expect(stats(rows, T10 - 1000)).toEqual({
      agentsRun: 1,
      conversations: 1,
      issuesWithSpend: 1,
      activeMs: 20 * 60 * 1000,
      trackingSince: T10 - 1000,
    });
  });
});

describe('models', () => {
  it('builds the per-model detail with a daily series and cost per million priced tokens', () => {
    const now = Date.parse('2026-12-05T12:00:00.000Z');
    const rows = priceRows([
      row({ cost: 1, input: 400_000, cacheRead: 600_000, output: 0 }),
      row({ hour: T10 - 24 * HOUR, cost: 1, input: 1_000_000, output: 0 }),
    ], NO_PRICING);
    const detail = models(rows, '7d', now)['claude-sonnet-4-6']!;
    expect(detail.cost).toBe(2);
    expect(detail.tokens.processed).toBe(2_000_000);
    expect(detail.cacheHit).toBe(0.3);
    expect(detail.costPerMillion).toBe(1);
    expect(detail.daily.at(-1)).toMatchObject({ cost: 1 });
    expect(detail.daily.at(-2)).toMatchObject({ cost: 1 });
  });
});

describe('advisor calls (PAN-7459)', () => {
  const rows = priceRows([row({ cost: 3 }), row({ cost: 1, advisor: true, accountKey: 'claude:native' })], NO_PRICING);

  it('gives a model one row for its requests and one for its advisor calls', () => {
    expect(byModel(rows).map((model) => [model.rank, model.model, model.advisor, model.cost, model.planShare])).toEqual([
      [1, 'claude-sonnet-4-6', false, 3, 0], [2, 'claude-sonnet-4-6', true, 1, 1],
    ]);
  });

  it('keeps one entry per model in the model detail', () => {
    const detail = models(rows, '7d', T10);
    expect(Object.keys(detail)).toEqual(['claude-sonnet-4-6']);
    expect(detail['claude-sonnet-4-6']!.cost).toBe(4);
  });
});
