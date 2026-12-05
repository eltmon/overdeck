import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  setupOverdeckTestDb,
  teardownOverdeckTestDb,
  type OverdeckTestDb,
} from '../../../../tests/helpers/overdeck-test-db.js';
import { getAgentRunCosts } from '../cost-agent-stats.js';

describe('getAgentRunCosts', () => {
  let odb: OverdeckTestDb;

  beforeEach(() => {
    odb = setupOverdeckTestDb();
  });

  afterEach(() => {
    teardownOverdeckTestDb(odb);
  });

  function insertRow(ts: number, agentId: string, cost: number): void {
    odb
      .raw()
      .prepare(`INSERT INTO cost_events (ts, agent_id, cost) VALUES (?, ?, ?)`)
      .run(ts, agentId, cost);
  }

  it('sums only the rows at or after sinceMs and reports the latest ts', () => {
    insertRow(1000, 'agent-pan-1', 1);
    insertRow(2000, 'agent-pan-1', 2);
    insertRow(3000, 'agent-pan-1', 4);

    const result = getAgentRunCosts({ agents: [{ agentId: 'agent-pan-1', sinceMs: 2000 }] });

    expect(result.get('agent-pan-1')).toEqual({
      costUsd: 6,
      lastEventAt: new Date(3000).toISOString(),
    });
  });

  it('omits an agent whose rows are all older than its sinceMs', () => {
    insertRow(1000, 'agent-pan-2', 1);

    const result = getAgentRunCosts({ agents: [{ agentId: 'agent-pan-2', sinceMs: 5000 }] });

    expect(result.has('agent-pan-2')).toBe(false);
  });

  it('keeps each agent sum independent and omits an agent id with no rows', () => {
    insertRow(1000, 'agent-pan-3', 1);
    insertRow(1000, 'agent-pan-4', 10);

    const result = getAgentRunCosts({
      agents: [
        { agentId: 'agent-pan-3', sinceMs: 0 },
        { agentId: 'agent-pan-4', sinceMs: 0 },
        { agentId: 'agent-pan-5', sinceMs: 0 },
      ],
    });

    expect(result.get('agent-pan-3')).toEqual({ costUsd: 1, lastEventAt: new Date(1000).toISOString() });
    expect(result.get('agent-pan-4')).toEqual({ costUsd: 10, lastEventAt: new Date(1000).toISOString() });
    expect(result.has('agent-pan-5')).toBe(false);
  });

  it('returns an empty map for an empty agents list without touching the database', () => {
    const result = getAgentRunCosts({ agents: [] });

    expect(result.size).toBe(0);
  });

  it('dedupes a repeated agent id by keeping the smallest sinceMs', () => {
    insertRow(1000, 'agent-pan-6', 1);
    insertRow(2000, 'agent-pan-6', 2);

    const result = getAgentRunCosts({
      agents: [
        { agentId: 'agent-pan-6', sinceMs: 5000 },
        { agentId: 'agent-pan-6', sinceMs: 1000 },
      ],
    });

    expect(result.get('agent-pan-6')).toEqual({
      costUsd: 3,
      lastEventAt: new Date(2000).toISOString(),
    });
  });
});
