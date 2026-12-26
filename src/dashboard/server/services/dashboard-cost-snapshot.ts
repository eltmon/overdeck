/** Heavy polling reads run only inside the dashboard database worker. */
import { attachComputeCost, computeCostByBucket, readComputeCostSnapshot } from '../../../lib/costs/compute-cost.js';
import { getAgentCostsByIssue } from '../../../lib/overdeck/cost-agent-stats.js';
import { getCostsByIssue } from '../../../lib/overdeck/cost-sync.js';

export function getCostsByIssueSnapshot() {
  const dbIssues = getCostsByIssue();
  // PAN-7320: the sidebar's per-agent numbers. Inside each row, because the page's delta reader keeps only rows.
  const agentCostsByIssue = getAgentCostsByIssue();

  const issues = Object.entries(dbIssues).map(([issueId, d]) => {
    return {
      issueId,
      totalCost: d.totalCost,
      tokenCount: d.inputTokens + d.outputTokens + d.cacheReadTokens + d.cacheWriteTokens,
      inputTokens: d.inputTokens,
      outputTokens: d.outputTokens,
      cacheReadTokens: d.cacheReadTokens,
      cacheWriteTokens: d.cacheWriteTokens,
      models: d.models,
      byModel: Object.fromEntries(
        Object.entries(d.models).map(([model, stats]) => [model, { cost: stats.cost, tokens: stats.tokens }])
      ),
      byStage: Object.fromEntries(
        Object.entries(d.stages || {}).map(([stage, stats]) => [stage, { cost: stats.cost, tokens: stats.tokens }])
      ),
      budgetWarning: d.budgetWarning,
      lastUpdated: d.lastUpdated,
      agentCosts: agentCostsByIssue[issueId],
    };
  });

  issues.sort((a, b) => b.totalCost - a.totalCost);

  // PAN-5841: estimated Fly compute per bucket, next to (not inside) token totalCost.
  type IssueRow = (typeof issues)[number];
  const emptyRow = (issueId: string): IssueRow => ({
    issueId, totalCost: 0, tokenCount: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0,
    models: {}, byModel: {}, byStage: {}, budgetWarning: false, lastUpdated: new Date(0).toISOString(),
    agentCosts: agentCostsByIssue[issueId],
  });
  let withCompute: Array<IssueRow & { computeCost: number }>;
  try {
    withCompute = attachComputeCost(issues, computeCostByBucket(readComputeCostSnapshot(Date.now()).machines), emptyRow);
  } catch (error) {
    console.warn(`[compute-events] by-issue compute cost unavailable: ${(error as Error).message}`);
    withCompute = issues.map((issue) => ({ ...issue, computeCost: 0 }));
  }

  return { status: 'live' as const, eventCount: withCompute.length, issues: withCompute };
}
