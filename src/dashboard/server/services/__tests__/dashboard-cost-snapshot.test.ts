import { beforeEach, describe, expect, it, vi } from 'vitest';
const { costs, agentCosts } = vi.hoisted(() => ({ costs: vi.fn(), agentCosts: vi.fn() }));
vi.mock('../../../../lib/overdeck/cost-sync.js', () => ({ getCostsByIssue: costs }));
vi.mock('../../../../lib/overdeck/cost-agent-stats.js', () => ({ getAgentCostsByIssue: agentCosts }));
vi.mock('../../../../lib/costs/compute-cost.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/costs/compute-cost.js')>();
  return { ...actual, readComputeCostSnapshot: vi.fn() };
});
import { readComputeCostSnapshot, type ComputeCostSnapshot, type ComputeMachineCost } from '../../../../lib/costs/compute-cost.js';
import { getCostsByIssueSnapshot } from '../dashboard-cost-snapshot.js';

const snapshot = vi.mocked(readComputeCostSnapshot);
const withMachines = (machines: Array<Partial<ComputeMachineCost>>) =>
  ({ machines } as unknown as ComputeCostSnapshot);

const base = { inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4,
  models: { model: { cost: 2, tokens: 10, calls: 3 } },
  stages: { work: { cost: 2, tokens: 10, calls: 3 } },
  providers: { openai: 2 }, budgetWarning: true, lastUpdated: '2026-09-09T00:00:00.000Z' };

beforeEach(() => {
  snapshot.mockReset();
  snapshot.mockReturnValue(withMachines([]));
  agentCosts.mockReset();
  agentCosts.mockReturnValue({});
});

describe('cost snapshot response no-loss audit', () => {
  it('preserves every field, all token classes, raw model calls, mapped breakdowns and ordering', () => {
    costs.mockReturnValue({ 'PAN-1': { ...base, totalCost: 2 }, 'PAN-2': { ...base, totalCost: 8 } });
    expect(getCostsByIssueSnapshot()).toEqual({ status: 'live', eventCount: 2, issues: [8, 2].map((totalCost, i) => ({
      issueId: i === 0 ? 'PAN-2' : 'PAN-1', totalCost, tokenCount: 10,
      inputTokens: 1, outputTokens: 2, cacheReadTokens: 3, cacheWriteTokens: 4,
      models: base.models, byModel: { model: { cost: 2, tokens: 10 } },
      byStage: { work: { cost: 2, tokens: 10 } }, budgetWarning: true, lastUpdated: base.lastUpdated,
      computeCost: 0,
    })) });
  });
  it('preserves the empty snapshot', () => {
    costs.mockReturnValue({});
    expect(getCostsByIssueSnapshot()).toEqual({ status: 'live', eventCount: 0, issues: [] });
  });
});

describe('cost snapshot compute cost (PAN-5841)', () => {
  it('adds an issue machine cost as computeCost and leaves totalCost as token cost', () => {
    costs.mockReturnValue({ 'PAN-1': { ...base, totalCost: 2 } });
    snapshot.mockReturnValue(withMachines([{ bucket: 'PAN-1', costUsd: 0.5 }]));

    const { issues } = getCostsByIssueSnapshot();

    expect(issues).toHaveLength(1);
    expect(issues[0]).toMatchObject({ issueId: 'PAN-1', totalCost: 2, computeCost: 0.5 });
  });

  it('returns every token entry with computeCost 0 when the compute snapshot fails', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    costs.mockReturnValue({ 'PAN-1': { ...base, totalCost: 2 }, 'PAN-2': { ...base, totalCost: 8 } });
    snapshot.mockImplementation(() => {
      throw new Error('unreadable log');
    });

    const result = getCostsByIssueSnapshot();

    expect(result.eventCount).toBe(2);
    expect(result.issues.map((i) => [i.issueId, i.computeCost])).toEqual([['PAN-2', 0], ['PAN-1', 0]]);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('[compute-events]'));
    warn.mockRestore();
  });

  it('adds a compute-only bucket as an entry with zero token cost', () => {
    costs.mockReturnValue({ 'PAN-1': { ...base, totalCost: 2 } });
    snapshot.mockReturnValue(withMachines([{ bucket: 'CONVERSATIONS', costUsd: 0.25 }]));

    const result = getCostsByIssueSnapshot();

    expect(result.eventCount).toBe(2);
    expect(result.issues[1]).toMatchObject({ issueId: 'CONVERSATIONS', totalCost: 0, tokenCount: 0, computeCost: 0.25 });
  });
});

describe('cost snapshot agent costs (PAN-7320)', () => {
  it('puts each issue its own agent costs inside its row', () => {
    costs.mockReturnValue({ 'PAN-1': { ...base, totalCost: 2 }, 'PAN-2': { ...base, totalCost: 1 } });
    agentCosts.mockReturnValue({ 'PAN-1': { 'agent-pan-1': 1.5 }, 'PAN-3': { 'agent-pan-3': 0.5 } });
    snapshot.mockReturnValue(withMachines([{ bucket: 'PAN-3', costUsd: 0.25 }]));

    const { issues } = getCostsByIssueSnapshot();

    expect(issues.map((issue) => [issue.issueId, issue.agentCosts])).toEqual([
      ['PAN-1', { 'agent-pan-1': 1.5 }],
      ['PAN-2', undefined],
      ['PAN-3', { 'agent-pan-3': 0.5 }],
    ]);
  });
});
