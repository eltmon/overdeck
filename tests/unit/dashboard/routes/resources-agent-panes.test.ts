import { Effect } from 'effect';
import { describe, expect, it, vi } from 'vitest';
import type { BackendPane } from '@overdeck/contracts';

/**
 * PAN-5842 FR-5: the Resources agent list and the agent stats rows include
 * only agent panes (panes with an agentId). A shell Overdeck never stamped,
 * such as a pane a Herdr restore left behind, is not an agent.
 */

const panes = vi.hoisted((): BackendPane[] => [
  {
    id: 'w1:p1',
    agentId: 'agent-pan-1',
    issue: 'PAN-1',
    role: 'work',
    harness: 'claude-code',
    model: 'claude-opus-5',
    state: 'working',
    terminalId: 'term-w1p1',
  },
  { id: 'w8G:p1', harness: 'unknown', model: 'unknown', state: 'idle', terminalId: 'term-w8Gp1' },
]);

vi.mock('../../../../src/dashboard/server/services/backend-inventory.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/services/backend-inventory.js')>(),
  getBackendPanes: async () => panes,
}));
// Cost stats run in a dashboard DB worker; this test reads only which panes are listed.
vi.mock('../../../../src/dashboard/server/services/dashboard-poll-snapshots.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/services/dashboard-poll-snapshots.js')>(),
  getAgentCostStatsSnapshot: async () => [],
}));
vi.mock('../../../../src/lib/agents.js', () => ({ listAgentStates: () => [] }));
vi.mock('../../../../src/lib/tmux.js', () => ({
  listSessionsSync: () => [],
  listPaneValuesSync: () => [],
  listSessions: () => Effect.succeed([]),
  listPaneValues: async () => [],
}));
vi.mock('../../../../src/lib/runtime-census.js', () => ({
  getRuntimeCensus: async () => ({ sessionNames: new Set(), processesByPid: new Map() }),
  getRuntimeCensusSnapshot: () => null,
  panePidsForSession: () => [],
  descendantPidsForSession: () => new Set(),
}));
// PAN-5843: w1:p1 is a live agent pane, so building the full payload probes a
// Herdr root pid. Force the tmux path so this test never opens a real socket.
vi.mock('../../../../src/lib/terminal-backends/select.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/lib/terminal-backends/select.js')>(),
  hostTerminalBackendName: async () => 'tmux',
}));
vi.mock('../../../../src/lib/system-health/cpu-psi.js', () => ({
  readCpuPsi: async () => ({ someAvg10: 0, someAvg60: 0 }),
}));
vi.mock('../../../../src/dashboard/server/routes/resources/history.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/history.js')>(),
  recordResourceHistorySample: vi.fn(),
}));

const { buildResourcesPayloadEffect } = await import('../../../../src/dashboard/server/routes/resources/snapshot.js');
const { listAgentPanes } = await import('../../../../src/dashboard/server/routes/resources/agents-stats.js');

describe('Resources lists only agent panes (PAN-5842)', () => {
  it('buildResourcesPayloadEffect returns the agent pane and not the bare shell', async () => {
    const payload = await Effect.runPromise(buildResourcesPayloadEffect());

    expect(payload.agents.map((agent) => agent.id)).toEqual(['w1:p1']);
  });

  it('listAgentPanes returns one row, for the agent pane', async () => {
    const rows = await listAgentPanes();

    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ id: 'w1:p1', issueId: 'PAN-1', role: 'work' });
  });
});
