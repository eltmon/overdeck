/**
 * PAN-6177: a collection phase that never settles falls back after
 * HEALTH_PHASE_TIMEOUT_MS, so the sampler keeps producing valid assessments
 * and the spawn gate leaves `measuring`. Every leaf read is mocked; the test
 * runs under fake timers and never reads /proc or runs tmux or ps.
 */
import type { BackendPane } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { available } from '../../../../lib/system-health/types.js';
import type { HostMetricSample } from '../../../../lib/system-health/types.js';

const GIB = 1024 ** 3;

const mocks = vi.hoisted(() => ({
  hostSample: vi.fn<() => Promise<HostMetricSample>>(),
  getBackendPanes: vi.fn<() => Promise<BackendPane[]>>(),
  degraded: vi.fn<() => boolean>(),
  getRuntimeCensus: vi.fn<() => Promise<unknown>>(),
}));

vi.mock('../../../../lib/system-health/collector.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/system-health/collector.js')>();
  return {
    ...actual,
    createHostHealthCollector: () => ({ platform: 'linux', sample: mocks.hostSample }),
  };
});

vi.mock('../backend-inventory.js', () => ({
  getBackendPanes: mocks.getBackendPanes,
  isBackendInventoryDegraded: mocks.degraded,
}));

vi.mock('../../../../lib/runtime-census.js', () => ({
  getRuntimeCensus: mocks.getRuntimeCensus,
  getRuntimeCensusSnapshot: () => null,
  descendantPidsForSession: () => new Set<number>(),
}));

vi.mock('../../routes/resources/shared.js', () => ({
  getDockerStatsCollector: () => ({ getStats: () => [] }),
}));

vi.mock('../../event-store.js', () => ({
  initEventStore: async () => ({ appendAsync: vi.fn(async () => {}) }),
}));

vi.mock('../../../../lib/smee.js', () => ({
  isSmeeConfigured: () => false,
  isSmeeProcessRunning: () => false,
}));

vi.mock('../../../../lib/system-health/config.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/system-health/config.js')>();
  return {
    ...actual,
    resolveSystemHealthConfig: () => actual.resolveSystemHealthConfig({
      resources: { memoryWarnGb: 4, memoryBlockGb: 2, agentWarnCount: 6, agentBlockCount: 8 } as never,
      env: {},
    }),
  };
});

vi.mock('../../../../lib/projects.js', () => ({
  resolveProjectFromIssueSync: () => null,
}));

vi.mock('../derived-issue-state.js', () => ({
  loadIssueStatesForIssues: async () => new Map(),
}));

import { unavailableHostSample } from '../../../../lib/system-health/collector.js';
import {
  _resetSystemHealthForTests,
  AGENT_INVENTORY_FALLBACK_MAX_AGE_MS,
  collectSystemHealth,
  getSystemHealthEvidenceSnapshot,
  setHostSampleObserver,
} from '../system-health-service.js';
import { HEALTH_PHASE_TIMEOUT_MS } from '../system-health-phases.js';

/** A live work agent pane. */
function workPane(issue: string): BackendPane {
  return {
    id: `agent-${issue.toLowerCase()}`,
    agentId: `agent-${issue.toLowerCase()}`,
    role: 'work',
    state: 'working',
    issue,
    harness: 'claude-code',
    model: 'm',
    stateSince: Date.now(),
  };
}

/** Starts the sampler and lets warm-up finish, so the snapshot is fresh. */
async function warmUp(): Promise<void> {
  await getSystemHealthEvidenceSnapshot();
  await vi.advanceTimersByTimeAsync(5_000);
  expect((await getSystemHealthEvidenceSnapshot()).compatibility.freshness.status).toBe('fresh');
}

/** One poll cycle while a phase hangs: the 10 s phase bound plus the 15 s poll. */
const HUNG_CYCLE_MS = 25_000;

/** A measured, healthy linux sample. */
function healthySample(): HostMetricSample {
  return {
    ...unavailableHostSample('linux', Date.now(), 'x'),
    availableMemoryBytes: available(32 * GIB),
    totalMemoryBytes: available(64 * GIB),
    memoryPressureSomeAvg10: available(0),
    memoryPressureFullAvg10: available(0),
  };
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(console, 'warn').mockImplementation(() => {});
  _resetSystemHealthForTests();
  mocks.hostSample.mockReset();
  mocks.hostSample.mockImplementation(async () => healthySample());
  mocks.getBackendPanes.mockReset();
  mocks.getBackendPanes.mockImplementation(async () => []);
  mocks.degraded.mockReset();
  mocks.degraded.mockImplementation(() => false);
  mocks.getRuntimeCensus.mockReset();
  mocks.getRuntimeCensus.mockImplementation(async () => ({ processesByPid: new Map() }));
});

afterEach(() => {
  _resetSystemHealthForTests();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('the host sample observer (PAN-7055)', () => {
  afterEach(() => setHostSampleObserver(null));

  it('gets the host reading while the agent inventory still hangs', async () => {
    mocks.getBackendPanes.mockImplementation(() => new Promise(() => {}));
    const observer = vi.fn();
    setHostSampleObserver(observer);

    const collecting = collectSystemHealth();
    await vi.advanceTimersByTimeAsync(0);
    expect(observer).toHaveBeenCalledWith(expect.objectContaining({ availableMemoryBytes: available(32 * GIB) }));

    await vi.advanceTimersByTimeAsync(HEALTH_PHASE_TIMEOUT_MS);
    await collecting;
  });

  it('cannot fail the collection by throwing', async () => {
    setHostSampleObserver(() => { throw new Error('disk full'); });
    const { accepted } = await collectSystemHealth();
    expect(accepted.host.metrics.availableMemoryBytes).toBe(32 * GIB);
  });
});

describe('a hung host phase', () => {
  it('still reaches fresh within 60 s and reports memory unmeasured', async () => {
    mocks.hostSample.mockImplementation(() => new Promise<HostMetricSample>(() => {}));

    await getSystemHealthEvidenceSnapshot();
    await vi.advanceTimersByTimeAsync(60_000);
    const snapshot = await getSystemHealthEvidenceSnapshot();

    expect(snapshot.compatibility.freshness.status).toBe('fresh');
    expect(snapshot.compatibility.admission.availableMemoryBytes).toBeNull();
    expect(snapshot.accepted.host.state).toBe('unavailable');
    expect(snapshot.accepted.admission.state).toBe('unavailable');
    expect(mocks.hostSample).toHaveBeenCalledTimes(1);
  });
});

describe('a hung agent inventory', () => {
  it('reaches fresh within 60 s with the work-agent count unmeasured when no earlier inventory exists', async () => {
    mocks.getBackendPanes.mockImplementation(() => new Promise<BackendPane[]>(() => {}));

    await getSystemHealthEvidenceSnapshot();
    await vi.advanceTimersByTimeAsync(60_000);
    const snapshot = await getSystemHealthEvidenceSnapshot();

    expect(snapshot.compatibility.freshness.status).toBe('fresh');
    expect(snapshot.compatibility.admission.admittedWorkAgentCount).toBeNull();
    expect(snapshot.accepted.admission.state).toBe('unavailable');
    expect(snapshot.accepted.admission.reasons.map((reason) => reason.code))
      .toContain('admission.work_agents.unavailable');
  });

  it('reuses the last completed inventory up to 120 s old', async () => {
    mocks.getBackendPanes.mockImplementation(async () => [workPane('PAN-1'), workPane('PAN-2')]);
    await warmUp();
    expect((await getSystemHealthEvidenceSnapshot()).compatibility.admission.admittedWorkAgentCount).toBe(2);
    const lastRealReadAt = Date.now() - 3_000; // the third warm-up collection, 2 s after start

    mocks.getBackendPanes.mockImplementation(() => new Promise<BackendPane[]>(() => {}));
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await getSystemHealthEvidenceSnapshot()).compatibility.admission.admittedWorkAgentCount).toBe(2);

    while (Date.now() - lastRealReadAt <= AGENT_INVENTORY_FALLBACK_MAX_AGE_MS) {
      await vi.advanceTimersByTimeAsync(HUNG_CYCLE_MS);
    }
    await vi.advanceTimersByTimeAsync(3 * HUNG_CYCLE_MS);
    expect((await getSystemHealthEvidenceSnapshot()).compatibility.admission.admittedWorkAgentCount).toBeNull();
  });

  it('treats a degraded read as unanswered: never 0, and it never refreshes the fallback', async () => {
    mocks.degraded.mockImplementation(() => true);

    await getSystemHealthEvidenceSnapshot();
    await vi.advanceTimersByTimeAsync(60_000);
    let snapshot = await getSystemHealthEvidenceSnapshot();
    expect(snapshot.compatibility.freshness.status).toBe('fresh');
    expect(snapshot.compatibility.admission.admittedWorkAgentCount).toBeNull();

    _resetSystemHealthForTests();
    mocks.degraded.mockImplementation(() => false);
    mocks.getBackendPanes.mockImplementation(async () => [workPane('PAN-1'), workPane('PAN-2')]);
    await warmUp();
    const lastRealReadAt = Date.now() - 3_000;

    mocks.degraded.mockImplementation(() => true);
    mocks.getBackendPanes.mockImplementation(async () => []);
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await getSystemHealthEvidenceSnapshot()).compatibility.admission.admittedWorkAgentCount).toBe(2);

    while (Date.now() - lastRealReadAt <= AGENT_INVENTORY_FALLBACK_MAX_AGE_MS) {
      await vi.advanceTimersByTimeAsync(15_000);
    }
    await vi.advanceTimersByTimeAsync(3 * 15_000);
    snapshot = await getSystemHealthEvidenceSnapshot();
    expect(snapshot.compatibility.admission.admittedWorkAgentCount).toBeNull();
  });

  it('reports the fallback for a rejected read instead of rejecting the collection', async () => {
    mocks.getBackendPanes.mockImplementation(async () => { throw new Error('herdr down'); });

    await getSystemHealthEvidenceSnapshot();
    await vi.advanceTimersByTimeAsync(60_000);
    const snapshot = await getSystemHealthEvidenceSnapshot();

    expect(snapshot.compatibility.freshness.status).toBe('fresh');
    expect(snapshot.compatibility.admission.admittedWorkAgentCount).toBeNull();
  });
});

describe('a hung runtime census', () => {
  it('leaves the work-agent count measured and attributes no memory', async () => {
    mocks.getRuntimeCensus.mockImplementation(() => new Promise(() => {}));
    mocks.getBackendPanes.mockImplementation(async () => [workPane('PAN-1')]);

    await getSystemHealthEvidenceSnapshot();
    await vi.advanceTimersByTimeAsync(60_000);
    const snapshot = await getSystemHealthEvidenceSnapshot();

    expect(snapshot.compatibility.freshness.status).toBe('fresh');
    expect(snapshot.compatibility.admission.admittedWorkAgentCount).toBe(1);
    expect(snapshot.compatibility.agents).toHaveLength(1);
    expect(snapshot.compatibility.agents[0]?.memoryBytes).toBe(0);
  });
});

describe('the newest collection\'s gaps reach the gate at once (D-16)', () => {
  it('a host timeout after warm-up nulls available memory at once while the accepted state is unchanged', async () => {
    await warmUp();
    expect((await getSystemHealthEvidenceSnapshot()).accepted.host.state).toBe('healthy');

    let resolveHost!: (sample: HostMetricSample) => void;
    mocks.hostSample.mockImplementation(() => new Promise<HostMetricSample>((resolve) => { resolveHost = resolve; }));
    await vi.advanceTimersByTimeAsync(15_000 + 10_000);
    let snapshot = await getSystemHealthEvidenceSnapshot();

    expect(snapshot.compatibility.freshness.status).toBe('fresh');
    expect(snapshot.accepted.host.state).toBe('healthy');
    expect(snapshot.compatibility.admission.availableMemoryBytes).toBeNull();

    // The gap clears on the next measured collection.
    mocks.hostSample.mockImplementation(async () => healthySample());
    resolveHost(healthySample());
    await vi.advanceTimersByTimeAsync(15_000);
    snapshot = await getSystemHealthEvidenceSnapshot();
    expect(snapshot.compatibility.admission.availableMemoryBytes).toBe(32 * GIB);
  });

  it('an expired inventory fallback nulls the count at once while the accepted count is unchanged', async () => {
    mocks.getBackendPanes.mockImplementation(async () => [workPane('PAN-1'), workPane('PAN-2')]);
    await warmUp();
    const lastRealReadAt = Date.now() - 3_000;
    mocks.getBackendPanes.mockImplementation(() => new Promise<BackendPane[]>(() => {}));

    // Cycle until the next collection is the first to find the fallback aged out.
    while (Date.now() + HUNG_CYCLE_MS - lastRealReadAt <= AGENT_INVENTORY_FALLBACK_MAX_AGE_MS) {
      await vi.advanceTimersByTimeAsync(HUNG_CYCLE_MS);
    }
    expect((await getSystemHealthEvidenceSnapshot()).compatibility.admission.admittedWorkAgentCount).toBe(2);

    // A host state change in the same collection keeps hysteresis holding the accepted metrics.
    mocks.hostSample.mockImplementation(async () => ({
      ...healthySample(),
      availableMemoryBytes: available(3 * GIB),
      memoryPressureSomeAvg10: available(10),
    }));
    await vi.advanceTimersByTimeAsync(HUNG_CYCLE_MS);
    const snapshot = await getSystemHealthEvidenceSnapshot();

    expect(snapshot.accepted.state).toBe('healthy');
    expect(snapshot.compatibility.admission.admittedWorkAgentCount).toBeNull();
    expect(snapshot.accepted.admission.admittedWorkAgentCount).toBe(2);
    expect(snapshot.compatibility.freshness.status).toBe('fresh');
  });
});
