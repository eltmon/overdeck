/**
 * PAN-832 WI-6: live issue cost comes from each running agent's ledger run
 * cost (resolveAgentLiveFigures), not the stored (soon-to-be-absent)
 * costSoFar. `readAgentRunCosts` is the one path to the database; it is
 * stubbed here (real `resolveAgentLiveFigures` stays live) so these tests
 * never touch SQLite and can assert exactly which agents it was asked about.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const { readAgentRunCostsMock } = vi.hoisted(() => ({ readAgentRunCostsMock: vi.fn() }));
vi.mock('../../../../lib/agents/agent-live-figures.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/agents/agent-live-figures.js')>();
  return { ...actual, readAgentRunCosts: readAgentRunCostsMock };
});

const { getLiveIssueCostForIssue, resolveIssueHeadlineCost } = await import('../issue-cost-resolver.js');

function agent(overrides: { id: string; issueId: string; status: 'starting' | 'running' | 'stopped'; costSoFar?: number }) {
  return { costSoFar: 0, ...overrides };
}

describe('resolveIssueHeadlineCost / getLiveIssueCostForIssue', () => {
  beforeEach(() => {
    readAgentRunCostsMock.mockReset();
    readAgentRunCostsMock.mockReturnValue(new Map());
  });

  it('takes the ledger run cost over a higher aggregate cost when it is higher', () => {
    const agents = [agent({ id: 'agent-pan-832', issueId: 'PAN-832', status: 'running', costSoFar: 0 })];
    const runCosts = new Map([['agent-pan-832', { costUsd: 3, lastEventAt: '2026-12-05T06:00:00.000Z' }]]);

    const resolved = resolveIssueHeadlineCost({ issueId: 'PAN-832', aggregateCost: 2, agents, runCosts });

    expect(resolved.liveCost).toBe(3);
    expect(resolved.resolvedTotalCost).toBe(3);
    // Injected runCosts bypasses the ledger reader entirely.
    expect(readAgentRunCostsMock).not.toHaveBeenCalled();
  });

  it('ignores agents of another issue and a stopped agent, and asks the ledger reader only about the live agents of the requested issue', () => {
    const agents = [
      agent({ id: 'agent-other-issue', issueId: 'PAN-1', status: 'running' }),
      agent({ id: 'agent-stopped', issueId: 'PAN-832', status: 'stopped' }),
      agent({ id: 'agent-pan-832', issueId: 'PAN-832', status: 'running' }),
    ];
    readAgentRunCostsMock.mockReturnValue(
      new Map([['agent-pan-832', { costUsd: 5, lastEventAt: '2026-12-05T06:00:00.000Z' }]]),
    );

    const liveCost = getLiveIssueCostForIssue('PAN-832', agents);

    expect(liveCost).toBe(5);
    expect(readAgentRunCostsMock).toHaveBeenCalledTimes(1);
    const askedIds = (readAgentRunCostsMock.mock.calls[0]![0] as Array<{ id: string }>).map((a) => a.id);
    expect(askedIds).toEqual(['agent-pan-832']);
  });

  it('returns null liveCost and falls back to the aggregate when no live agent has a run cost', () => {
    const agents = [agent({ id: 'agent-pan-832', issueId: 'PAN-832', status: 'running', costSoFar: 0 })];

    const resolved = resolveIssueHeadlineCost({ issueId: 'PAN-832', aggregateCost: 2, agents });

    expect(resolved.liveCost).toBeNull();
    expect(resolved.resolvedTotalCost).toBe(2);
  });
});
