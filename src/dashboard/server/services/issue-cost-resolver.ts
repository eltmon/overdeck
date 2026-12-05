import { AgentStatus, type AgentSnapshot } from '@overdeck/contracts';
import type { AgentState } from '../../../lib/agents/agent-state-read.js';
import type { AgentRunCost } from '../../../lib/overdeck/cost-agent-stats.js';
import { readAgentRunCosts, resolveAgentLiveFigures } from '../../../lib/agents/agent-live-figures.js';

type HeadlineCostAgent = Pick<AgentSnapshot, 'issueId' | 'costSoFar' | 'status'> & {
  id: string;
  startedAt?: string;
  harness?: AgentState['harness'];
};

interface ResolveIssueHeadlineCostOptions {
  issueId: string;
  aggregateCost?: number;
  agents: ReadonlyArray<HeadlineCostAgent>;
  runCosts?: Map<string, AgentRunCost>;
}

export interface ResolvedIssueHeadlineCost {
  aggregateCost: number | null;
  liveCost: number | null;
  resolvedTotalCost: number | null;
}

const LIVE_AGENT_STATUSES = new Set<AgentStatus>(['starting', 'running']);

function normalizeIssueId(issueId: string): string {
  return issueId.trim().toUpperCase();
}

function normalizePositiveCost(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : null;
}

export function getLiveIssueCostForIssue(
  issueId: string,
  agents: ReadonlyArray<HeadlineCostAgent>,
  runCosts?: Map<string, AgentRunCost>,
): number | null {
  const normalizedIssueId = normalizeIssueId(issueId);
  const liveAgentsOfIssue = agents.filter(
    (agent) => normalizeIssueId(agent.issueId) === normalizedIssueId && LIVE_AGENT_STATUSES.has(agent.status),
  );
  const resolvedRunCosts = runCosts ?? readAgentRunCosts(
    liveAgentsOfIssue.map((agent) => ({ id: agent.id, startedAt: agent.startedAt ?? new Date(0).toISOString() })),
  );

  let maxLiveCost: number | null = null;
  for (const agent of liveAgentsOfIssue) {
    const candidate = normalizePositiveCost(
      resolveAgentLiveFigures(agent, { runCost: resolvedRunCosts.get(agent.id) }).costSoFar,
    );
    if (candidate === null) continue;
    if (maxLiveCost === null || candidate > maxLiveCost) {
      maxLiveCost = candidate;
    }
  }

  return maxLiveCost;
}

export function resolveIssueHeadlineCost({
  issueId,
  aggregateCost,
  agents,
  runCosts,
}: ResolveIssueHeadlineCostOptions): ResolvedIssueHeadlineCost {
  const normalizedAggregateCost = normalizePositiveCost(aggregateCost);
  const liveCost = getLiveIssueCostForIssue(issueId, agents, runCosts);

  return {
    aggregateCost: normalizedAggregateCost,
    liveCost,
    resolvedTotalCost:
      normalizedAggregateCost === null
        ? liveCost
        : liveCost === null
          ? normalizedAggregateCost
          : Math.max(normalizedAggregateCost, liveCost),
  };
}
