import { mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  getAgentCostStats,
  getAgentCostStatsFullScan,
  getAgentCostsByIssue,
} from '../../../src/lib/overdeck/cost-agent-stats.js';
import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../src/lib/overdeck/infra.js';

// A module-wide mock: infra.ts then also skips the install, which is the state under test.
vi.mock('../../../src/lib/overdeck/cost-agent-rollup.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/overdeck/cost-agent-rollup.js')>()),
  ensureCostAgentRollup: vi.fn(() => false),
}));

let originalOverdeckHome: string | undefined;
let testHome: string;

beforeEach(() => {
  originalOverdeckHome = process.env.OVERDECK_HOME;
  testHome = join(tmpdir(), `pan-6484-agent-stats-fallback-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(testHome, { recursive: true });
  process.env.OVERDECK_HOME = testHome;
});

afterEach(() => {
  vi.restoreAllMocks();
  closeOverdeckDatabase();
  if (originalOverdeckHome === undefined) {
    delete process.env.OVERDECK_HOME;
  } else {
    process.env.OVERDECK_HOME = originalOverdeckHome;
  }
  rmSync(testHome, { recursive: true, force: true });
});

describe('getAgentCostStats rollup fallback (PAN-6484)', () => {
  it('falls back to the full scan with one warning when the rollup cannot be installed', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const db = getOverdeckDatabase();
    expect(db.prepare("SELECT name FROM sqlite_master WHERE name = 'cost_agent_rollup'").get()).toBeUndefined();
    db.prepare(`INSERT INTO cost_events (ts, agent_id, cost, source_file) VALUES (1000, 'agent-1', 0.25, 'claude-code')`).run();

    const nowMs = 2_000_000; // cutoff = nowMs - 30min > ts=1000, so the row is outside the burn window
    const first = getAgentCostStats({ agentIds: ['agent-1'], nowMs });
    expect(first).toEqual(getAgentCostStatsFullScan({ agentIds: ['agent-1'], nowMs }));
    expect(first).toEqual([['agent-1', { burnUsdPerHour: 0, hypotheticalUsdPerHour: 0, totalUsd: 0.25 }]]);
    getAgentCostStats({ agentIds: ['agent-1'], nowMs });

    expect(warnSpy).toHaveBeenCalledTimes(1);
    expect(String(warnSpy.mock.calls[0]![0])).toContain('[cost-agent-rollup]');
  });
});

describe('getAgentCostsByIssue without the rollup (PAN-7320)', () => {
  it('answers no agent costs instead of scanning the ledger', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    getOverdeckDatabase()
      .prepare(`INSERT INTO cost_events (ts, agent_id, cost, source_file) VALUES (1000, 'agent-pan-1', 0.25, 'claude-code')`)
      .run();

    expect(getAgentCostsByIssue()).toEqual({});
  });
});
