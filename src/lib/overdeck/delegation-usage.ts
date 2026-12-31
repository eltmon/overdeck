/**
 * What one delegated worker used, summed from `cost_events` when somebody reads it (PAN-8211).
 * Usage often arrives after the report, so the delegation log never stores an amount.
 *
 * The rules are those of the gateway usage and the review routes: one call without a price makes the
 * whole amount unknown, and no recorded call is unknown too, never 0.
 */
import type { DelegationUsage } from '@overdeck/contracts';

import { getOverdeckDatabase } from './infra.js';

export const UNKNOWN_USAGE: DelegationUsage = { tokens: null, costUsd: null, basis: 'unknown' };

interface UsageRow {
  calls: number;
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  unpriced: number;
  reported: number;
}

/** The calls of the agent `agentId` from `fromMs` until `beforeMs`. */
export function delegationUsageOf(agentId: string, fromMs: number, beforeMs: number = Number.MAX_SAFE_INTEGER): DelegationUsage {
  const row = getOverdeckDatabase().prepare(`
    SELECT COUNT(*) AS calls,
      COALESCE(SUM(input), 0) AS input, COALESCE(SUM(output), 0) AS output,
      COALESCE(SUM(cache_read), 0) AS cacheRead, COALESCE(SUM(cache_write), 0) AS cacheWrite,
      COALESCE(SUM(cost), 0) AS cost,
      COALESCE(SUM(cost_basis IS 'unknown' OR cost IS NULL OR (cost_basis IS NULL AND cost = 0
        AND COALESCE(input, 0) + COALESCE(output, 0) + COALESCE(cache_read, 0) + COALESCE(cache_write, 0) > 0)), 0) AS unpriced,
      COALESCE(SUM(cost_basis IS 'reported'), 0) AS reported
    FROM cost_events WHERE agent_id = ? AND ts >= ? AND ts < ?
  `).get<UsageRow>(agentId, fromMs, beforeMs)!;
  if (row.calls === 0) return UNKNOWN_USAGE;
  const { input, output, cacheRead, cacheWrite } = row;
  const tokens = input + output + cacheRead + cacheWrite > 0 ? { input, output, cacheRead, cacheWrite } : null;
  if (row.unpriced > 0) return { tokens, costUsd: null, basis: 'unknown' };
  return { tokens, costUsd: row.cost, basis: row.reported === row.calls ? 'reported' : 'estimated' };
}
