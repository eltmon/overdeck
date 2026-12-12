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
  getSystemHealthEvidenceSnapshot,
} from '../system-health-service.js';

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
