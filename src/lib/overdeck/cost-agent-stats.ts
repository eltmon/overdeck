/** Canonical resource-cost read: aggregate in SQLite; never materialize ledger events. */
import { getOverdeckDatabase } from './infra.js';

export interface AgentCostStats {
  burnUsdPerHour: number;
  hypotheticalUsdPerHour: number;
  totalUsd: number;
}

export function getAgentCostStats(input: {
  agentIds: string[];
  nowMs: number;
}): Array<[string, AgentCostStats]> {
  if (input.agentIds.length === 0) return [];
  const rows = getOverdeckDatabase().prepare(`
    SELECT agent_id AS agentId,
      SUM(CASE WHEN source_file IS 'subscription-covered' THEN 0 ELSE COALESCE(cost, 0) END) AS totalUsd,
      SUM(CASE WHEN ts >= ? AND source_file IS NOT 'subscription-covered' THEN COALESCE(cost, 0) ELSE 0 END) AS recentBillable,
      SUM(CASE WHEN ts >= ? AND source_file IS 'subscription-covered' THEN COALESCE(cost, 0) ELSE 0 END) AS recentHypothetical
    FROM cost_events
    WHERE agent_id IN (${input.agentIds.map(() => '?').join(',')})
    GROUP BY agent_id
  `).all(input.nowMs - 30 * 60_000, input.nowMs - 30 * 60_000, ...input.agentIds) as Array<{
    agentId: string; totalUsd: number; recentBillable: number; recentHypothetical: number;
  }>;
  // Preserve rounding to cents, the inclusive 30-minute window,
  // and omission of subscription-covered charges from lifetime billable cost.
  // The ledger stores covered usage in source_file; hypotheticalCost and
  // subscriptionCovered are only fields on the pure builder's input events.
  return rows.map(row => [row.agentId, {
    burnUsdPerHour: Math.round(row.recentBillable * 2 * 100) / 100,
    hypotheticalUsdPerHour: Math.round(row.recentHypothetical * 2 * 100) / 100,
    totalUsd: Math.round(row.totalUsd * 100) / 100,
  }]);
}

export interface AgentRunCost {
  /** Summed ledger cost in USD for the window. */
  costUsd: number;
  /** ISO timestamp of the newest ledger row in the window. */
  lastEventAt: string;
}

/**
 * PAN-832: per-agent spend since each agent's run start, from the cost ledger
 * (the table the issue header reads). One statement for all requested agents.
 */
export function getAgentRunCosts(input: {
  agents: ReadonlyArray<{ agentId: string; sinceMs: number }>;
}): Map<string, AgentRunCost> {
  const result = new Map<string, AgentRunCost>();
  const bySinceMs = new Map<string, number>();
  for (const agent of input.agents) {
    const existing = bySinceMs.get(agent.agentId);
    if (existing === undefined || agent.sinceMs < existing) {
      bySinceMs.set(agent.agentId, agent.sinceMs);
    }
  }
  if (bySinceMs.size === 0) return result;
  const agents = [...bySinceMs.entries()];
  // A VALUES-joined window table, not an OR chain: at ~1000 agents an
  // `(agent_id = ? AND ts >= ?) OR ...` expression tree hits SQLite's
  // default expression-depth limit (1000) and the statement throws.
  const valuesPlaceholders = agents.map(() => '(?, ?)').join(', ');
  const params = agents.flatMap(([agentId, sinceMs]) => [agentId, sinceMs]);
  const rows = getOverdeckDatabase().prepare(`
    WITH agent_window(agent_id, since_ms) AS (VALUES ${valuesPlaceholders})
    SELECT w.agent_id AS agentId, SUM(COALESCE(c.cost, 0)) AS costUsd, MAX(c.ts) AS lastTs
    FROM agent_window w
    JOIN cost_events c ON c.agent_id = w.agent_id AND c.ts >= w.since_ms
    GROUP BY w.agent_id
  `).all(...params) as Array<{ agentId: string; costUsd: number; lastTs: number }>;
  for (const row of rows) {
    result.set(row.agentId, { costUsd: row.costUsd, lastEventAt: new Date(row.lastTs).toISOString() });
  }
  return result;
}
