/** What agents on a custom gateway used, for the Agents Directory (PAN-8204). */
import type { DirectoryGatewayUsage } from '@overdeck/contracts';

import { getOverdeckDatabase } from './infra.js';

export const NO_GATEWAY_USAGE: DirectoryGatewayUsage = { tokens: null, costUsd: null, basis: 'unknown' };

/**
 * One total for each agent, from its ledger rows for gateway models. The ledger
 * holds one row for each request, so a transcript that is read twice counts once.
 * One call with an unknown price makes the total unknown: a sum without it would
 * look like the whole cost.
 */
export function readGatewayUsage(agentIds: readonly string[]): Map<string, DirectoryGatewayUsage> {
  if (agentIds.length === 0) return new Map();
  const rows = getOverdeckDatabase().prepare(`
    SELECT agent_id AS agentId,
      SUM(COALESCE(input, 0) + COALESCE(cache_read, 0) + COALESCE(cache_write, 0)) AS input,
      SUM(COALESCE(output, 0)) AS output,
      SUM(COALESCE(cost, 0)) AS cost,
      SUM(cost_basis IS NOT 'reported' AND cost_basis IS NOT 'estimated') AS unknown,
      SUM(cost_basis IS 'estimated') AS estimated
    FROM cost_events
    WHERE agent_id IN (${agentIds.map(() => '?').join(',')}) AND model LIKE 'custom:%'
    GROUP BY agent_id
  `).all(...agentIds) as Array<{ agentId: string; input: number; output: number; cost: number; unknown: number; estimated: number }>;
  return new Map(rows.map((row) => [row.agentId, {
    tokens: row.input + row.output > 0 ? { input: row.input, output: row.output } : null,
    costUsd: row.unknown > 0 ? null : row.cost,
    basis: row.unknown > 0 ? 'unknown' : row.estimated > 0 ? 'estimated' : 'reported',
  }]));
}
