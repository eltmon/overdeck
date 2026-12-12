import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackendPane } from '@overdeck/contracts';

/**
 * PAN-5840 WI-3: GET /api/resources carries `held` (built from every pane)
 * and `paid` (the paid collector's cached snapshot) beside an unchanged
 * `agents[]`, and the snapshot service owns the paid collector's lifetime.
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
    workspace: '/home/u/p/workspaces/feature-pan-1',
  },
  { id: 'w8G:p1', harness: 'unknown', model: 'unknown', state: 'idle', terminalId: 'term-w8Gp1', workspace: '/home/u' },
]);

const paidSpies = vi.hoisted(() => ({ start: vi.fn(), stop: vi.fn() }));

vi.mock('../../../../src/dashboard/server/services/backend-inventory.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/services/backend-inventory.js')>(),
  getBackendPanes: async () => panes,
}));
vi.mock('../../../../src/dashboard/server/services/dashboard-poll-snapshots.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/services/dashboard-poll-snapshots.js')>(),
  getAgentCostStatsSnapshot: async () => [],
}));
vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getIssues: () => [{ identifier: 'pan-1', title: 'First issue' }] }),
}));
vi.mock('../../../../src/dashboard/server/routes/resources/paid-resources.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/dashboard/server/routes/resources/paid-resources.js')>(),
  startPaidResourcesCollector: paidSpies.start,
  stopPaidResourcesCollector: paidSpies.stop,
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
// w1:p1 is a live agent pane, so building the payload probes a root pid.
// Force the tmux path so this test never opens a real Herdr socket.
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

const {
  buildResourcesPayloadEffect,
  resetResourcesSnapshotForTests,
  startResourcesSnapshotService,
  stopResourcesSnapshotService,
} = await import('../../../../src/dashboard/server/routes/resources/snapshot.js');
const { resetReclaimForTests, setReclaimIssueClosedReaderForTests, setReclaimVenvCandidatesForTests } = await import('../../../../src/dashboard/server/routes/resources/reclaim.js');

describe('Resources snapshot serves held and paid (PAN-5840)', () => {
  // PAN-5845 D20: the snapshot reads which held issues are closed; never read a real issue state.
  beforeEach(() => {
    setReclaimIssueClosedReaderForTests(async () => false);
  });

  afterEach(() => {
    resetReclaimForTests();
    resetResourcesSnapshotForTests();
    paidSpies.start.mockClear();
    paidSpies.stop.mockClear();
  });

  it('keeps agents[] to agent panes and lists the no-agent pane under held', async () => {
    const payload = await Effect.runPromise(buildResourcesPayloadEffect());

    expect(payload.agents.map((agent) => agent.id)).toEqual(['w1:p1']);
    expect(payload.held.unmanagedPanes.map((pane) => pane.paneId)).toEqual(['w8G:p1']);
    expect(payload.held.issues.map((row) => [row.issueId, row.title])).toEqual([['PAN-1', 'First issue']]);
    expect(payload.held.liveAgentCount).toBe(1);
  });

  it('asks which held issues are closed before grouping Finished (PAN-5845 D20)', async () => {
    const reader = vi.fn(async () => false);
    setReclaimIssueClosedReaderForTests(reader);
    const payload = await Effect.runPromise(buildResourcesPayloadEffect());

    expect(reader).toHaveBeenCalledWith('PAN-1');
    expect(payload.held.finished).toEqual([]);
  });

  it('one build reads each closed-issue id once, even when a pane issue is also a venv candidate (PAN-6438)', async () => {
    const reader = vi.fn(async () => false);
    setReclaimIssueClosedReaderForTests(reader);
    setReclaimVenvCandidatesForTests([{ issueId: 'PAN-1', path: '/x/.venv', diskBytes: 2 * 1024 ** 3 }]);

    await Effect.runPromise(buildResourcesPayloadEffect());

    expect(reader).toHaveBeenCalledTimes(1);
    expect(reader).toHaveBeenCalledWith('PAN-1');
  });

  it('one closed read feeds both Finished and the venv reclaim candidate (PAN-6438)', async () => {
    const workPane = panes[0]!;
    const state = workPane.state;
    workPane.state = 'idle';
    try {
      setReclaimIssueClosedReaderForTests(async (issueId) => issueId === 'PAN-1');
      setReclaimVenvCandidatesForTests([{ issueId: 'PAN-1', path: '/x/.venv', diskBytes: 2 * 1024 ** 3 }]);

      const payload = await Effect.runPromise(buildResourcesPayloadEffect());

      expect(payload.held.finished.map((agent) => agent.paneId)).toEqual(['w1:p1']);
      expect(payload.reclaimCandidates).toEqual(expect.arrayContaining([
        expect.objectContaining({ kind: 'venv', issueId: 'PAN-1', diskBytes: 2 * 1024 ** 3 }),
      ]));
    } finally {
      workPane.state = state;
    }
  });

  it('serves paid as null when the paid collector has no snapshot', async () => {
    const payload = await Effect.runPromise(buildResourcesPayloadEffect());

    expect(payload.paid).toBeNull();
  });

  it('starts the paid collector with the snapshot service and stops it with it', () => {
    startResourcesSnapshotService();
    startResourcesSnapshotService();
    expect(paidSpies.start).toHaveBeenCalledTimes(1);

    stopResourcesSnapshotService();
    expect(paidSpies.stop).toHaveBeenCalled();
  });
});
