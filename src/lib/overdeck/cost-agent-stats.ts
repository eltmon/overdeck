/** Canonical resource-cost read: aggregate in SQLite; never materialize ledger events. */
import { ensureCostAgentRollup } from './cost-agent-rollup.js';
import { getOverdeckDatabase } from './infra.js';
import { RALLY_ID } from '../issue-id-pattern.js';

export interface AgentCostStats {
  burnUsdPerHour: number;
  hypotheticalUsdPerHour: number;
  totalUsd: number;
}

const BURN_WINDOW_MS = 30 * 60_000;
let agentRollupFallbackWarned = false;

function warnAgentRollupFallbackOnce(): void {
  if (agentRollupFallbackWarned) return;
  agentRollupFallbackWarned = true;
  console.warn('[cost-agent-rollup] rollup unavailable; agent cost reads scan the ledger or are left out');
}

function roundCents(value: number): number {
  return Math.round(value * 100) / 100;
}

/** Reference full-scan aggregate (pre-PAN-6484). Fallback and test oracle. */
export function getAgentCostStatsFullScan(input: {
  agentIds: string[];
  nowMs: number;
}): Array<[string, AgentCostStats]> {
  if (input.agentIds.length === 0) return [];
  const cutoff = input.nowMs - BURN_WINDOW_MS;
  const rows = getOverdeckDatabase().prepare(`
    SELECT agent_id AS agentId,
      SUM(CASE WHEN source_file IS 'subscription-covered' THEN 0 ELSE COALESCE(cost, 0) END) AS totalUsd,
      SUM(CASE WHEN ts >= ? AND source_file IS NOT 'subscription-covered' THEN COALESCE(cost, 0) ELSE 0 END) AS recentBillable,
      SUM(CASE WHEN ts >= ? AND source_file IS 'subscription-covered' THEN COALESCE(cost, 0) ELSE 0 END) AS recentHypothetical
    FROM cost_events
    WHERE agent_id IN (${input.agentIds.map(() => '?').join(',')})
    GROUP BY agent_id
  `).all(cutoff, cutoff, ...input.agentIds) as Array<{
    agentId: string; totalUsd: number; recentBillable: number; recentHypothetical: number;
  }>;
  // Preserve rounding to cents, the inclusive 30-minute window,
  // and omission of subscription-covered charges from lifetime billable cost.
  // The ledger stores covered usage in source_file; hypotheticalCost and
  // subscriptionCovered are only fields on the pure builder's input events.
  return rows.map(row => [row.agentId, {
    burnUsdPerHour: roundCents(row.recentBillable * 2),
    hypotheticalUsdPerHour: roundCents(row.recentHypothetical * 2),
    totalUsd: roundCents(row.totalUsd),
  }]);
}

/**
 * PAN-6484: lifetime billable totals come from the trigger-maintained
 * cost_agent_rollup table; only the 30-minute burn/hypothetical window still
 * scans cost_events, over idx_cost_agent_id(agent_id, ts). Falls back to the
 * full scan (warning once) if the rollup cannot be installed.
 */
export function getAgentCostStats(input: {
  agentIds: string[];
  nowMs: number;
}): Array<[string, AgentCostStats]> {
  if (input.agentIds.length === 0) return [];
  const db = getOverdeckDatabase();
  if (!ensureCostAgentRollup(db)) {
    warnAgentRollupFallbackOnce();
    return getAgentCostStatsFullScan(input);
  }
  const cutoff = input.nowMs - BURN_WINDOW_MS;
  // One statement reads one SQLite snapshot, so a concurrent insert can never
  // land between the lifetime total and the 30-minute window (PAN-6484).
  const rows = db.prepare(agentCostStatsSql(input.agentIds.length))
    .all(...input.agentIds, cutoff, ...input.agentIds) as Array<{
      agentId: string; totalUsd: number; recentBillable: number; recentHypothetical: number;
    }>;
  return rows.map(row => [row.agentId, {
    burnUsdPerHour: roundCents(row.recentBillable * 2),
    hypotheticalUsdPerHour: roundCents(row.recentHypothetical * 2),
    totalUsd: roundCents(row.totalUsd),
  }]);
}

/** Lifetime totals from cost_agent_rollup joined with the 30-minute window from cost_events. Params: ids, cutoff, ids. */
export function agentCostStatsSql(count: number): string {
  const ids = Array.from({ length: count }, () => '?').join(',');
  return `
    SELECT r.agent_id AS agentId,
      r.billable_cost + r.billable_err AS totalUsd,
      COALESCE(w.recentBillable, 0) AS recentBillable,
      COALESCE(w.recentHypothetical, 0) AS recentHypothetical
    FROM cost_agent_rollup r
    LEFT JOIN (
      SELECT agent_id,
        SUM(CASE WHEN source_file IS NOT 'subscription-covered' THEN COALESCE(cost, 0) ELSE 0 END) AS recentBillable,
        SUM(CASE WHEN source_file IS 'subscription-covered' THEN COALESCE(cost, 0) ELSE 0 END) AS recentHypothetical
      FROM cost_events
      WHERE agent_id IN (${ids}) AND ts >= ?
      GROUP BY agent_id
    ) w ON w.agent_id = r.agent_id
    WHERE r.agent_id IN (${ids})`;
}

export interface AgentCostSplit {
  /** Charged usage in USD. */
  billedUsd: number;
  /** What the usage that a subscription covered would have cost. */
  coveredUsd: number;
  tokens: number;
}

/** PAN-7669: lifetime usage of each agent, billed and covered apart. An agent without a ledger row is left out. */
export function getAgentCostSplit(agentIds: readonly string[]): Map<string, AgentCostSplit> {
  if (agentIds.length === 0) return new Map();
  const rows = getOverdeckDatabase().prepare(`
    SELECT agent_id AS agentId,
      SUM(CASE WHEN source_file IS 'subscription-covered' THEN 0 ELSE COALESCE(cost, 0) END) AS billedUsd,
      SUM(CASE WHEN source_file IS 'subscription-covered' THEN COALESCE(cost, 0) ELSE 0 END) AS coveredUsd,
      SUM(COALESCE(input, 0) + COALESCE(output, 0) + COALESCE(cache_read, 0) + COALESCE(cache_write, 0)) AS tokens
    FROM cost_events
    WHERE agent_id IN (${agentIds.map(() => '?').join(',')})
    GROUP BY agent_id
  `).all(...agentIds) as Array<AgentCostSplit & { agentId: string }>;
  return new Map(rows.map(({ agentId, billedUsd, coveredUsd, tokens }) => [agentId, { billedUsd, coveredUsd, tokens }]));
}

/** Ids that name an issue's agent: `agent-pan-1`, `planning-pan-1`, `strike-pan-1`, with any suffix. */
const ISSUE_AGENT_ID = new RegExp(`^(?:agent|planning|strike)-(${RALLY_ID}|[a-z]+-\\d+)(?:-|$)`, 'i');

/**
 * PAN-7320: lifetime billable USD of each agent, by upper-case issue id. Reads
 * only the rollup: without it the answer is empty, never a ledger scan.
 */
export function getAgentCostsByIssue(): Record<string, Record<string, number>> {
  const db = getOverdeckDatabase();
  if (!ensureCostAgentRollup(db)) {
    warnAgentRollupFallbackOnce();
    return {};
  }
  const rows = db.prepare(`
    SELECT agent_id AS agentId, billable_cost + billable_err AS totalUsd
    FROM cost_agent_rollup
    WHERE agent_id LIKE 'agent-%' OR agent_id LIKE 'planning-%' OR agent_id LIKE 'strike-%'
  `).all() as Array<{ agentId: string; totalUsd: number }>;

  const byIssue: Record<string, Record<string, number>> = {};
  for (const { agentId, totalUsd } of rows) {
    const issueId = ISSUE_AGENT_ID.exec(agentId)?.[1]?.toUpperCase();
    const cost = Math.round(totalUsd * 10_000) / 10_000;
    if (!issueId || cost === 0) continue;
    (byIssue[issueId] ??= {})[agentId] = cost;
  }
  return byIssue;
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
