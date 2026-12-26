import type { SystemHealthSnapshot as AcceptedSystemHealthSnapshot } from '@overdeck/contracts';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/dashboard/server/services/dashboard-poll-snapshots.js', () => ({
  getAgentCostStatsSnapshot: async () => [],
}));

// PAN-3917: derived state comes from its owners; stub the door to stay offline.
const derivedStates = vi.hoisted(() => new Map<string, { issueId: string; state: string }>());
const derivedDoors = vi.hoisted(() => ({
  getDerivedIssueState: vi.fn(async (issueId: string) => ({ issueId, state: 'working' })),
  loadIssueStatesForIssues: vi.fn(async (issueIds: Iterable<string>) => new Map<string, { issueId: string; state: string }>()),
}));
vi.mock('../../../../src/dashboard/server/services/derived-issue-state.js', () => {
  derivedDoors.getDerivedIssueState.mockImplementation(async (issueId: string) =>
    derivedStates.get(issueId) ?? { issueId, state: 'working' });
  derivedDoors.loadIssueStatesForIssues.mockImplementation(async (issueIds: Iterable<string>) =>
    new Map([...issueIds].map((id) => [id, derivedStates.get(id) ?? { issueId: id, state: 'working' }])));
  return {
    loadIssueStatesForProject: async (_p: string, issueIds: readonly string[]) =>
      new Map(issueIds.map((id) => [id, derivedStates.get(id) ?? { issueId: id, state: 'working' }])),
    getDerivedIssueState: derivedDoors.getDerivedIssueState,
    loadIssueStatesForIssues: derivedDoors.loadIssueStatesForIssues,
    listReadyIssuesForProject: async () => [],
  };
});

// PAN-6438: IssueDataService's derived-state cache, the first answer loadClosedIssueIds reads.
const issueServiceDerived = vi.hoisted(() => new Map<string, { issueId: string; state: string }>());
vi.mock('../../../../src/dashboard/server/services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({
    getIssues: () => [],
    getDerivedState: (issueId: string) => issueServiceDerived.get(issueId.toUpperCase()) ?? null,
  }),
}));

// PAN-3917 (W6): the stack's state is derived per project, so the issue must
// resolve to one. The real registry has no MIN project in this environment.
vi.mock('../../../../src/lib/projects.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../src/lib/projects.js')>();
  return {
    ...actual,
    resolveProjectFromIssueSync: (issueId: string) => (
      issueId.toUpperCase().startsWith('MIN-')
        ? { projectKey: 'myn', projectPath: '/repos/myn' }
        : actual.resolveProjectFromIssueSync(issueId)
    ),
  };
});

vi.mock('../../../../src/dashboard/server/services/backend-inventory.js', () => ({
  getBackendPanes: async () => [],
  getBackendPanesForIssue: async () => [],
  hasLiveBackendPane: async () => false,
}));

// PAN-5843: building the whole payload resolves a backend and may probe a
// Herdr root pid; keep this test on the tmux path and off the real census.
vi.mock('../../../../src/lib/terminal-backends/select.js', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../../src/lib/terminal-backends/select.js')>(),
  hostTerminalBackendName: async () => 'tmux',
}));
vi.mock('../../../../src/lib/runtime-census.js', () => ({
  getRuntimeCensus: async () => ({ sessionNames: new Set(), processesByPid: new Map() }),
  getRuntimeCensusSnapshot: () => null,
  panePidsForSession: () => [],
}));

import {
  buildReclaimPayload,
  deleteResourceVenvEffect,
  getResourcesEffect,
  resetCurrentDockerStatsReaderForTests,
  resetReclaimForTests,
  resetSpawnGateHealthEvidenceReaderForTests,
  setCurrentDockerStatsReaderForTests,
  setReclaimIssueClosedReaderForTests,
  setReclaimProjectRootForTests,
  setReclaimVenvCandidatesForTests,
  setReclaimVenvDeleteForTests,
  setSpawnGateHealthEvidenceReaderForTests,
  listReclaimVenvIssueIds,
  loadClosedIssueIds,
  type ResourceStack,
} from '../../../../src/dashboard/server/routes/resources.js';
import type { SystemHealthSnapshot } from '../../../../src/dashboard/server/services/system-health-service.js';
import { readRepoPullRequestsNow } from '../../../../src/lib/overdeck/pr-listing.js';

afterEach(() => {
  resetCurrentDockerStatsReaderForTests();
  resetSpawnGateHealthEvidenceReaderForTests();
  resetReclaimForTests();
  derivedStates.clear();
  issueServiceDerived.clear();
  derivedDoors.getDerivedIssueState.mockClear();
  derivedDoors.loadIssueStatesForIssues.mockClear();
  vi.useRealTimers();
});

describe('loadClosedIssueIds is cache-first (PAN-6438)', () => {
  it('loadClosedIssueIds answers from IssueDataService\'s derived cache without calling getDerivedIssueState or loadIssueStatesForIssues', async () => {
    issueServiceDerived.set('PAN-1', { issueId: 'PAN-1', state: 'merged' });

    const closed = await loadClosedIssueIds(['pan-1']);

    expect([...closed]).toEqual(['PAN-1']);
    expect(derivedDoors.getDerivedIssueState).not.toHaveBeenCalled();
    expect(derivedDoors.loadIssueStatesForIssues).not.toHaveBeenCalled();
  });

  it('cache misses go to one loadIssueStatesForIssues call, and a second call within 60 s makes no new call; after 60 s it calls again', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-12-12T12:00:00Z'));
    derivedStates.set('PAN-2', { issueId: 'PAN-2', state: 'closed' });

    const first = await loadClosedIssueIds(['PAN-1', 'PAN-2', 'PAN-3']);
    vi.setSystemTime(new Date('2026-12-12T12:00:59Z'));
    const second = await loadClosedIssueIds(['PAN-1', 'PAN-2', 'PAN-3']);

    expect([...first]).toEqual(['PAN-2']);
    expect([...second]).toEqual(['PAN-2']);
    expect(derivedDoors.loadIssueStatesForIssues).toHaveBeenCalledTimes(1);
    expect(derivedDoors.loadIssueStatesForIssues).toHaveBeenCalledWith(['PAN-1', 'PAN-2', 'PAN-3']);

    vi.setSystemTime(new Date('2026-12-12T12:01:00Z'));
    await loadClosedIssueIds(['PAN-1', 'PAN-2', 'PAN-3']);

    expect(derivedDoors.loadIssueStatesForIssues).toHaveBeenCalledTimes(2);
    expect(derivedDoors.loadIssueStatesForIssues).toHaveBeenLastCalledWith(['PAN-1', 'PAN-2', 'PAN-3']);
    expect(derivedDoors.getDerivedIssueState).not.toHaveBeenCalled();
  });

  it('a failed batch call marks nothing closed and caches nothing, so the next call retries', async () => {
    derivedStates.set('PAN-4', { issueId: 'PAN-4', state: 'merged' });
    derivedDoors.loadIssueStatesForIssues.mockRejectedValueOnce(new Error('forge down'));

    const failed = await loadClosedIssueIds(['PAN-4']);
    const retried = await loadClosedIssueIds(['PAN-4']);

    expect([...failed]).toEqual([]);
    expect([...retried]).toEqual(['PAN-4']);
    expect(derivedDoors.loadIssueStatesForIssues).toHaveBeenCalledTimes(2);
  });

  it('an id the batch answer leaves out is not cached, so the next call asks for it again', async () => {
    derivedStates.set('PAN-5', { issueId: 'PAN-5', state: 'closed' });
    // The project's read failed: the batch resolves without PAN-5.
    derivedDoors.loadIssueStatesForIssues.mockResolvedValueOnce(new Map());

    const partial = await loadClosedIssueIds(['PAN-5']);
    const retried = await loadClosedIssueIds(['PAN-5']);

    expect([...partial]).toEqual([]);
    expect([...retried]).toEqual(['PAN-5']);
    expect(derivedDoors.loadIssueStatesForIssues).toHaveBeenCalledTimes(2);
  });

  it('deleteResourceVenvEffect asks GitHub itself for its issue, not the cache', async () => {
    // The cache says merged; a deletion needs a fresh answer (PAN-7396).
    issueServiceDerived.set('PAN-1', { issueId: 'PAN-1', state: 'merged' });
    const deleted: string[] = [];
    setReclaimProjectRootForTests('/repo');
    setReclaimVenvDeleteForTests(async (path) => { deleted.push(path); });

    const response = await Effect.runPromise(deleteResourceVenvEffect('pan-1'));

    expect(derivedDoors.getDerivedIssueState).toHaveBeenCalledWith('PAN-1', { readMemberPullRequests: readRepoPullRequestsNow });
    expect(response.status).toBe(409);
    expect(deleted).toEqual([]);
  });
});

describe('resources reclaim payload', () => {
  it('returns a RAM and disk reclaim candidate for a merged stack with no live agent', async () => {
    setMergedReviewStatus();
    setCurrentDockerStatsReaderForTests(() => [container('api', { memoryUsage: 2 * 1024 ** 3 })]);
    setSpawnGateHealthEvidenceReaderForTests(async () => ({
      accepted: acceptedHealthFixture(),
      compatibility: healthFixture(),
    }));

    const body = await getResourcesJson();

    expect(body.reclaimCandidates).toEqual(expect.arrayContaining([
      expect.objectContaining({
        kind: 'stack',
        issueId: 'MIN-857',
        ramBytes: 2 * 1024 ** 3,
      }),
    ]));
  });

  it('excludes a merged stack when a live agent references the issue', () => {
    const payload = buildReclaimPayload([stack()], [{ issueId: 'MIN-857', hasLiveTmuxSession: true }]);

    expect(payload.reclaimCandidates).toHaveLength(0);
  });

  it('returns venv candidates only for closed issues and deletes only after closure validation', async () => {
    const deleted: string[] = [];
    setReclaimIssueClosedReaderForTests(async (issueId) => issueId === 'MIN-857');
    setReclaimVenvCandidatesForTests([{ issueId: 'MIN-857', path: '/unused/.venv', diskBytes: 2 * 1024 ** 3 }]);
    setReclaimProjectRootForTests('/repo');
    setReclaimVenvDeleteForTests(async (path) => { deleted.push(path); });

    const payload = buildReclaimPayload([], [], {
      closedIssueIds: await loadClosedIssueIds(listReclaimVenvIssueIds()),
    });
    expect(payload.reclaimCandidates).toEqual(expect.arrayContaining([
      expect.objectContaining({ kind: 'venv', issueId: 'MIN-857', diskBytes: 2 * 1024 ** 3 }),
    ]));

    const ok = await Effect.runPromise(deleteResourceVenvEffect('min-857'));
    expect(await readJsonBody(ok)).toMatchObject({ ok: true, issueId: 'MIN-857' });
    expect(deleted).toEqual(['/repo/workspaces/feature-min-857/.venv']);

    const refused = await Effect.runPromise(deleteResourceVenvEffect('min-999'));
    expect(refused.status).toBe(409);
  });

  it('returns reclaim totals and mirrors disk total into hostVitals.disk.reclaimableBytes', async () => {
    setMergedReviewStatus();
    setCurrentDockerStatsReaderForTests(() => [container('api', { memoryUsage: 1 })]);
    setSpawnGateHealthEvidenceReaderForTests(async () => ({
      accepted: acceptedHealthFixture(),
      compatibility: healthFixture(),
    }));

    const body = await getResourcesJson();

    expect(body.reclaimTotals.diskBytes).toBe(body.hostVitals.disk.reclaimableBytes);
  });
});

async function getResourcesJson(): Promise<Record<string, any>> {
  const response = await Effect.runPromise(getResourcesEffect());
  return readJsonBody(response);
}

async function readJsonBody(response: Awaited<ReturnType<typeof Effect.runPromise>>) {
  const raw = response.body as { body: Uint8Array } | null;
  const text = raw?.body ? new TextDecoder().decode(raw.body) : '{}';
  return JSON.parse(text) as Record<string, any>;
}

function setMergedReviewStatus() {
  derivedStates.set('MIN-857', { issueId: 'MIN-857', state: 'merged' });
}

function stack(): ResourceStack {
  return {
    id: 'MIN-857',
    issueId: 'MIN-857',
    issueTitle: 'MIN-857',
    composeProject: 'myn-feature-min-857',
    serviceCount: 1,
    services: [],
    aggregates: { cpuPercent: 1, memoryBytes: 2, diskBytes: 3 },
    state: 'merged',
  };
}

function container(service: string, overrides: Record<string, unknown> = {}) {
  return {
    id: `container-${service}`,
    name: `myn-feature-min-857-${service}-1`,
    cpuPercent: 1,
    memoryUsage: 100,
    memoryLimit: 1024,
    memoryPercent: 10,
    networkIn: 0,
    networkOut: 0,
    status: 'running',
    labels: {
      'com.docker.compose.project': 'myn-feature-min-857',
      'com.docker.compose.service': service,
    },
    ...overrides,
  };
}


function acceptedHealthFixture(): AcceptedSystemHealthSnapshot {
  const gib = 1024 ** 3;
  return {
    version: 2,
    state: 'healthy',
    updatedAt: '2026-07-07T12:00:00.000Z',
    nextPollMs: 15_000,
    host: {
      state: 'healthy',
      platform: 'linux',
      reasons: [],
      metrics: {
        cpuPercent: 0,
        loadAverage1m: 0,
        loadPerCore1m: 0,
        totalMemoryBytes: 16 * gib,
        usedMemoryBytes: 8 * gib,
        availableMemoryBytes: 8 * gib,
        memoryUsedPercent: 50,
        memoryPressureSomeAvg10: 0,
        memoryPressureFullAvg10: 0,
        memoryPressureFreePercent: null,
        swapTotalBytes: 0,
        swapUsedBytes: 0,
        swapUsedPercent: 0,
        swapActivityBytesPerMinute: 0,
        committedMemoryBytes: 8 * gib,
        commitLimitBytes: 24 * gib,
        virtualCommitmentPercent: 33.3,
      },
    },
    admission: {
      state: 'open',
      availableMemoryBytes: 8 * gib,
      admittedWorkAgentCount: 0,
      reasons: [],
    },
    agents: [],
    services: [],
    topConsumers: [],
    summary: healthFixture().summary,
  };
}

function healthFixture(): SystemHealthSnapshot {
  return {
    severity: 'normal',
    state: 'healthy',
    updatedAt: '2026-07-07T12:00:00.000Z',
    summary: {
      cpuPercent: 0,
      loadAverage1m: 0,
      loadPerCore1m: 0,
      totalMemoryBytes: 16 * 1024 ** 3,
      usedMemoryBytes: 8 * 1024 ** 3,
      availableMemoryBytes: 8 * 1024 ** 3,
      memoryUsedPercent: 50,
      swapTotalBytes: 0,
      swapUsedBytes: 0,
      swapUsedPercent: 0,
      overcommitPercent: 0,
      agentCount: 0,
      workAgentCount: 0,
      planningAgentCount: 0,
      specialistSessionCount: 0,
      leakedSpecialistCount: 0,
      containerCount: 0,
      containerMemoryBytes: 0,
      overdeckMemoryBytes: 0,
      overdeckMemoryPercent: 0,
    },
    thresholds: {
      memoryAvailableWarningBytes: 4 * 1024 ** 3,
      memoryAvailableCriticalBytes: 2 * 1024 ** 3,
      swapUsedWarningPercent: 40,
      swapUsedCriticalPercent: 70,
      cpuLoadWarningPerCore: 2,
      cpuLoadCriticalPerCore: 4,
      overcommitWarningPercent: 80,
      overcommitCriticalPercent: 95,
    },
    reasons: [],
    structuredReasons: [],
    admission: { admittedWorkAgentCount: 0 },
    agents: [],
    leakedSpecialists: [],
    topConsumers: [],
    smeeRelay: { configured: false, running: false, status: 'not_configured', message: 'not configured' },
    deployStaleness: null,
    freshness: {
      status: 'fresh',
      observedAt: '2026-07-07T12:00:00.000Z',
    },
    transitionVersion: 1,
  };
}
