import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildAgentStatsSnapshot,
  getAgentStatsSnapshotEffect,
  resetAgentStatsCachesForTests,
  type AgentCostEvent,
  type AgentProcessRecord,
  type MinimalAgentState,
} from '../../../../src/dashboard/server/routes/resources.js';

const NOW_MS = Date.parse('2026-07-07T12:00:00.000Z');

afterEach(() => {
  resetAgentStatsCachesForTests();
});

describe('agent resource stats payload', () => {
  // PAN-3917 FR-12: an agent row is a live backend pane, so the state that
  // drops a row is the pane's own `exited` — not a stored `stopped` status.
  it('does not query tmux or start a cost worker when no agents are active', async () => {
    const listSessionNames = vi.fn(() => Effect.succeed([]));
    const readCostStats = vi.fn(async () => []);
    const snapshot = await Effect.runPromise(getAgentStatsSnapshotEffect({
      listAgents: async () => [{ ...agent('exited'), status: 'exited' }],
      listSessionNames,
      readCostStats,
    }));
    expect(snapshot.agents).toEqual([]);
    expect(snapshot.hostVitals.agents.totalUsd).toBe(0);
    expect(listSessionNames).not.toHaveBeenCalled();
    expect(readCostStats).not.toHaveBeenCalled();
  });

  it('reads one aggregate snapshot for active agents while retaining zero-cost missing rows', async () => {
    const readCostStats = vi.fn(async () => [['agent-a', {
      burnUsdPerHour: 2, hypotheticalUsdPerHour: 0.5, totalUsd: 10,
    }]] as Array<[string, { burnUsdPerHour: number; hypotheticalUsdPerHour: number; totalUsd: number }]>);
    const snapshot = await Effect.runPromise(getAgentStatsSnapshotEffect({
      nowMs: NOW_MS,
      listAgents: async () => [agent('agent-a'), agent('agent-b'), { ...agent('exited'), status: 'exited' }],
      listSessionNames: () => Effect.succeed([]),
      readCostStats,
    }));
    expect(readCostStats).toHaveBeenCalledExactlyOnceWith(['agent-a', 'agent-b']);
    expect(snapshot.agents.map(row => [row.id, row.burnUsdPerHour, row.totalUsd])).toEqual([
      ['agent-a', 2, 10], ['agent-b', 0, 0],
    ]);
    expect(snapshot.hostVitals.agents).toEqual({ burnUsdPerHour: 2, hypotheticalUsdPerHour: 0.5, totalUsd: 10 });
  });

  it('looks cost up by agent key, not pane id, and renders the agent key as agentId on the row', async () => {
    const readCostStats = vi.fn(async () => [['agent-pan-1', {
      burnUsdPerHour: 0, hypotheticalUsdPerHour: 0, totalUsd: 4,
    }]] as Array<[string, { burnUsdPerHour: number; hypotheticalUsdPerHour: number; totalUsd: number }]>);
    const snapshot = await Effect.runPromise(getAgentStatsSnapshotEffect({
      nowMs: NOW_MS,
      listAgents: async () => [{ ...agent('w1:p1'), agentKey: 'agent-pan-1' }],
      backendName: async () => 'tmux',
      listSessionNames: () => Effect.succeed([]),
      readCostStats,
    }));

    expect(readCostStats).toHaveBeenCalledExactlyOnceWith(['agent-pan-1']);
    expect(readCostStats).not.toHaveBeenCalledWith(['w1:p1']);
    expect(snapshot.agents[0]).toMatchObject({ id: 'w1:p1', agentId: 'agent-pan-1', totalUsd: 4 });
  });

  it('extrapolates recent agent cost events into burn dollars per hour', () => {
    const snapshot = buildAgentStatsSnapshot({
      nowMs: NOW_MS,
      agents: [agent('agent-pan-2464-work')],
      sessionRoots: [],
      processes: [],
      costEventsByAgent: new Map([
        ['agent-pan-2464-work', [
          costEvent('agent-pan-2464-work', 20, 0.55),
          costEvent('agent-pan-2464-work', 5, 0.50),
        ]],
      ]),
    });

    expect(snapshot.agents[0].burnUsdPerHour).toBeGreaterThanOrEqual(2.00);
    expect(snapshot.agents[0].burnUsdPerHour).toBeLessThanOrEqual(2.20);
  });

  it('moves subscription-covered usage into hypothetical burn for tooltip display', () => {
    const snapshot = buildAgentStatsSnapshot({
      nowMs: NOW_MS,
      agents: [agent('agent-pan-2464-subscription')],
      sessionRoots: [],
      processes: [],
      costEventsByAgent: new Map([
        ['agent-pan-2464-subscription', [
          {
            ...costEvent('agent-pan-2464-subscription', 10, 0.75),
            subscriptionCovered: true,
          },
        ]],
      ]),
    });

    expect(snapshot.agents[0]).toMatchObject({
      burnUsdPerHour: 0,
      hypotheticalUsdPerHour: 1.5,
      totalUsd: 0,
    });
  });

  it('sums a four-process pid tree from one batched process parse', async () => {
    const readProcessTable = vi.fn(async (): Promise<AgentProcessRecord[]> => [
      process(100, 1, 1, 10_000),
      process(110, 100, 2.5, 20_000),
      process(120, 110, 3.25, 30_000),
      process(130, 100, 4.75, 40_000),
      process(999, 1, 99, 900_000),
    ]);

    const listSessionNames = vi.fn(() => Effect.succeed(['agent-pan-2464-tree']));
    const snapshot = await Effect.runPromise(getAgentStatsSnapshotEffect({
      nowMs: NOW_MS,
      listAgents: async () => [agent('agent-pan-2464-tree')],
      backendName: async () => 'tmux',
      listSessionNames,
      listPanePids: () => Effect.succeed([100]),
      readProcessTable,
      queryCostEvents: () => [],
    }));

    expect(listSessionNames).toHaveBeenCalledTimes(1);
    expect(readProcessTable).toHaveBeenCalledTimes(1);
    expect(snapshot.agents[0]).toMatchObject({
      id: 'agent-pan-2464-tree',
      rootPid: 100,
      processCount: 4,
      cpuPercent: 11.5,
      memoryBytes: 100_000,
    });
  });

  it('feeds hostVitals.agents.burnUsdPerHour from summed per-session burn rates', () => {
    const snapshot = buildAgentStatsSnapshot({
      nowMs: NOW_MS,
      agents: [
        agent('agent-pan-2464-a'),
        agent('agent-pan-2464-b'),
      ],
      sessionRoots: [],
      processes: [],
      costEventsByAgent: new Map([
        ['agent-pan-2464-a', [costEvent('agent-pan-2464-a', 10, 0.50)]],
        ['agent-pan-2464-b', [costEvent('agent-pan-2464-b', 10, 0.25)]],
      ]),
    });

    expect(snapshot.hostVitals.agents.burnUsdPerHour).toBe(1.5);
  });
});

describe('agent idle chip (PAN-5843)', () => {
  it('drives idleMinutes and the working/idle state from readIdleAgeMs, never pane metadata', async () => {
    const readIdleAgeMs = vi.fn(() => 60_000);
    const snapshot = await Effect.runPromise(getAgentStatsSnapshotEffect({
      nowMs: NOW_MS,
      listAgents: async () => [agent('agent-a')],
      backendName: async () => 'tmux',
      listSessionNames: () => Effect.succeed([]),
      readCostStats: async () => [],
      readIdleAgeMs,
    }));

    expect(readIdleAgeMs).toHaveBeenCalledWith('agent-a', NOW_MS);
    expect(snapshot.agents[0].statusChip).toEqual({ state: 'working', idleMinutes: 1, fanOut: false });
  });

  it('falls back to the pane status when there is no idle-age signal', async () => {
    const readIdleAgeMs = vi.fn(() => null);
    const snapshot = await Effect.runPromise(getAgentStatsSnapshotEffect({
      nowMs: NOW_MS,
      listAgents: async () => [
        { ...agent('agent-blocked'), status: 'blocked' },
        { ...agent('agent-done'), status: 'done' },
      ],
      backendName: async () => 'tmux',
      listSessionNames: () => Effect.succeed([]),
      readCostStats: async () => [],
      readIdleAgeMs,
    }));

    expect(snapshot.agents.find((row) => row.id === 'agent-blocked')?.statusChip)
      .toMatchObject({ state: 'working', idleMinutes: null });
    expect(snapshot.agents.find((row) => row.id === 'agent-done')?.statusChip)
      .toMatchObject({ state: 'idle', idleMinutes: null });
  });

  it('memoizes idle age for 15s, extrapolating forward, and reprobes once the memo expires', async () => {
    const readIdleAgeMs = vi.fn(() => 55_000);
    const common = {
      listAgents: async () => [agent('agent-memo')],
      backendName: async () => 'tmux' as const,
      listSessionNames: () => Effect.succeed([]),
      readCostStats: async () => [],
      readIdleAgeMs,
    };
    const base = NOW_MS;

    const first = await Effect.runPromise(getAgentStatsSnapshotEffect({ ...common, nowMs: base }));
    expect(first.agents[0].statusChip.idleMinutes).toBe(0);
    expect(readIdleAgeMs).toHaveBeenCalledTimes(1);

    const second = await Effect.runPromise(getAgentStatsSnapshotEffect({ ...common, nowMs: base + 5_000 }));
    expect(second.agents[0].statusChip.idleMinutes).toBe(1);
    expect(readIdleAgeMs).toHaveBeenCalledTimes(1);

    await Effect.runPromise(getAgentStatsSnapshotEffect({ ...common, nowMs: base + 16_000 }));
    expect(readIdleAgeMs).toHaveBeenCalledTimes(2);
  });
});

describe('Herdr agent rows (PAN-5843)', () => {
  it('resolves a root pid from the probed shell pid and sums its process subtree, never touching tmux', async () => {
    const readShellPid = vi.fn(async () => 500);
    const readProcessTable = vi.fn(async (): Promise<AgentProcessRecord[]> => [
      process(500, 1, 1.5, 10_000),
      process(510, 500, 20, 200_000),
      process(520, 510, 3, 30_000),
      process(999, 1, 99, 900_000),
    ]);
    const listSessionNames = vi.fn(() => Effect.succeed([]));

    const snapshot = await Effect.runPromise(getAgentStatsSnapshotEffect({
      nowMs: NOW_MS,
      listAgents: async () => [{ ...agent('w1:p1'), terminalId: 'term_a' }],
      backendName: async () => 'herdr',
      readShellPid,
      readProcessTable,
      listSessionNames,
      queryCostEvents: () => [],
    }));

    expect(listSessionNames).not.toHaveBeenCalled();
    expect(readShellPid).toHaveBeenCalledExactlyOnceWith('w1:p1');
    expect(snapshot.agents[0]).toMatchObject({
      id: 'w1:p1',
      rootPid: 500,
      processCount: 3,
      cpuPercent: 24.5,
      memoryBytes: 240_000,
    });
  });

  it('reuses a cached root pid while it stays in the process table, and reprobes once it leaves', async () => {
    const readShellPid = vi.fn(async () => 500);
    const listAgents = async () => [{ ...agent('w1:p1'), terminalId: 'term_a' }];
    const tableWithPid = async (): Promise<AgentProcessRecord[]> => [process(500, 1, 1, 10_000)];
    const tableWithoutPid = async (): Promise<AgentProcessRecord[]> => [process(600, 1, 1, 10_000)];

    await Effect.runPromise(getAgentStatsSnapshotEffect({
      nowMs: NOW_MS, listAgents, backendName: async () => 'herdr',
      readShellPid, readProcessTable: tableWithPid, queryCostEvents: () => [],
    }));
    await Effect.runPromise(getAgentStatsSnapshotEffect({
      nowMs: NOW_MS, listAgents, backendName: async () => 'herdr',
      readShellPid, readProcessTable: tableWithPid, queryCostEvents: () => [],
    }));
    expect(readShellPid).toHaveBeenCalledTimes(1);

    await Effect.runPromise(getAgentStatsSnapshotEffect({
      nowMs: NOW_MS, listAgents, backendName: async () => 'herdr',
      readShellPid, readProcessTable: tableWithoutPid, queryCostEvents: () => [],
    }));
    expect(readShellPid).toHaveBeenCalledTimes(2);
  });

  it('leaves one pane\'s root pid null on a failed probe without blocking another pane\'s row', async () => {
    const readShellPid = vi.fn(async (paneId: string) => {
      if (paneId === 'w1:p1') throw new Error('pane_not_found');
      return 700;
    });

    const snapshot = await Effect.runPromise(getAgentStatsSnapshotEffect({
      nowMs: NOW_MS,
      listAgents: async () => [
        { ...agent('w1:p1'), terminalId: 'term_a' },
        { ...agent('w2:p1'), terminalId: 'term_b' },
      ],
      backendName: async () => 'herdr',
      readShellPid,
      readProcessTable: async () => [process(700, 1, 2, 20_000)],
      queryCostEvents: () => [],
    }));

    expect(snapshot.agents.find((row) => row.id === 'w1:p1')).toMatchObject({ rootPid: null, processCount: 0 });
    expect(snapshot.agents.find((row) => row.id === 'w2:p1')).toMatchObject({ rootPid: 700, processCount: 1 });
  });
});

function agent(id: string): MinimalAgentState {
  return {
    id,
    agentKey: id,
    issueId: 'PAN-2464',
    role: 'work',
    model: 'codex-test',
    status: 'running',
    startedAt: new Date(NOW_MS - 60 * 60 * 1000).toISOString(),
    lastActivity: new Date(NOW_MS - 60 * 1000).toISOString(),
  };
}

function costEvent(agentId: string, minutesAgo: number, cost: number): AgentCostEvent {
  return {
    ts: new Date(NOW_MS - minutesAgo * 60 * 1000).toISOString(),
    type: 'cost',
    agentId,
    issueId: 'PAN-2464',
    sessionType: 'work',
    provider: 'test',
    model: 'codex-test',
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cost,
  };
}

function process(
  pid: number,
  ppid: number,
  cpuPercent: number,
  rssBytes: number,
): AgentProcessRecord {
  return { pid, ppid, cpuPercent, rssBytes };
}
