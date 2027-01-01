import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const readProcMemoryMock = vi.fn();
const loadConfigSyncMock = vi.fn();
const getStatsMock = vi.fn();
const resolveProjectFromIssueSyncMock = vi.fn();
const loadCloisterConfigSyncMock = vi.fn();
const listRunningAgentsMock = vi.fn();
const getAgentRuntimeStateSyncMock = vi.fn();
const setAgentPausedMock = vi.fn();
const stopAgentMock = vi.fn();
const listLiveAgentIdsMock = vi.fn();
const readCpuPsiMock = vi.hoisted(() => vi.fn(async (): Promise<{ someAvg10: number | null; someAvg60: number | null }> => ({
  someAvg10: null,
  someAvg60: null,
})));
const osMocks = vi.hoisted(() => ({
  cpus: vi.fn(),
  loadavg: vi.fn(),
  platform: vi.fn(),
}));
const logDeaconEventMock = vi.hoisted(() => vi.fn());
const execFileMock = vi.fn((_cmd: string, _args: string[], _opts: unknown, cb: (err: unknown, res: { stdout: string; stderr: string }) => void) => {
  cb(null, { stdout: '', stderr: '' });
});

vi.mock('../../../../src/dashboard/server/services/system-health-service.js', () => ({
  readProcMemory: (...args: unknown[]) => readProcMemoryMock(...args),
}));

vi.mock('../../../../src/lib/persistent-logger.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/persistent-logger.js')>()),
  logDeaconEvent: logDeaconEventMock,
}));

vi.mock('../../../../src/lib/config-yaml/load.js', () => ({
  loadConfigSync: (...args: unknown[]) => loadConfigSyncMock(...args),
}));

// The host's real /proc/pressure/cpu must not leak into governor tests (PAN-4311).
vi.mock('../../../../src/lib/system-health/cpu-psi.js', () => ({
  readCpuPsi: () => readCpuPsiMock(),
}));

vi.mock('../../../../src/dashboard/server/routes/resources/shared.js', () => ({
  getDockerStatsCollector: () => ({ getStats: (...args: unknown[]) => getStatsMock(...args) }),
}));

vi.mock('../../../../src/lib/projects.js', () => ({
  resolveProjectFromIssueSync: (...args: unknown[]) => resolveProjectFromIssueSyncMock(...args),
}));

vi.mock('../../../../src/lib/cloister/config.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/cloister/config.js')>()),
  loadCloisterConfigSync: (...args: unknown[]) => loadCloisterConfigSyncMock(...args),
}));

vi.mock('../../../../src/lib/agents/queries.js', () => ({
  listRunningAgents: (...args: unknown[]) => Effect.sync(() => listRunningAgentsMock(...args)),
}));

// Fake terminal backend: the live inventory the governor reads (#4109).
vi.mock('../../../../src/lib/terminal-backends/inventory.js', () => ({
  listLiveAgentIds: (...args: unknown[]) => listLiveAgentIdsMock(...args),
}));

vi.mock('../../../../src/lib/agents/runtime-state.js', () => ({
  getAgentRuntimeStateSync: (...args: unknown[]) => getAgentRuntimeStateSyncMock(...args),
}));

vi.mock('../../../../src/lib/agents/agent-state.js', () => ({
  setAgentPaused: (...args: unknown[]) => Effect.sync(() => { setAgentPausedMock(...args); return null; }),
  GOVERNOR_SLOT_PAUSE_REASON_PREFIX: '[governor-slot]',
}));

vi.mock('../../../../src/lib/agents/termination.js', () => ({
  stopAgent: (...args: unknown[]) => Effect.sync(() => { stopAgentMock(...args); }),
}));

vi.mock('node:child_process', () => ({
  exec: vi.fn(),
  execFile: (...args: unknown[]) => (execFileMock as any)(...args),
}));

vi.mock('node:os', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:os')>();
  osMocks.platform.mockImplementation(actual.platform);
  return {
    ...actual,
    cpus: (...args: unknown[]) => osMocks.cpus(...args),
    loadavg: (...args: unknown[]) => osMocks.loadavg(...args),
    platform: () => osMocks.platform(),
  };
});

import { assessMemoryPressure, automaticResumeBand, classifyMemoryPressure, nextGovernorMode, nextGovernorModeWithRunway, resetGovernorModeForTests, getCachedMemoryVerdict, selectStackShedCandidates, selectAgentToPause, shed, type GovernorReserves, readGovernorReserves } from '../../../../src/lib/cloister/memory-governor.js';
import {
  type ResourceStack,
  type StackContainerResource,
} from '../../../../src/dashboard/server/routes/resources/stacks.js';
import { windowsMemorySnapshot } from '../../../../src/dashboard/server/services/proc-memory.js';

// Moved here from src/lib/cloister/memory-governor.ts, which no production code called (PAN-3958 CH-8).
/**
 * Admission predicate (PRD AC-3, pinned public shape — specialist-budget,
 * tiered-eviction, and memory-paced-boot all call this exact signature):
 * fits only if the footprint leaves the SOFT reserve intact.
 */
function canAdmit(footprintBytes: number, availableBytes: number): boolean {
  return footprintBytes <= availableBytes - readGovernorReserves().softBytes;
}

const GIB = 1024 ** 3;
const GOVERNOR_RESOURCES = {
  governorSoftReserveGb: 8,
  governorHardReserveGb: 4,
  governorRecoveryReserveGb: 12,
  governorSwapSoftFreePercent: 25,
  governorSwapRecoveryFreePercent: 50,
  governorPsiFullShedAvg10: 1,
  governorPsiCalmReadmitAvg10: 0.05,
  governorPsiCalmWindowMs: 600_000,
  governorCpuSoftLoadPerCore: 1.5,
  governorCpuRecoveryLoadPerCore: 1,
  governorCpuPsiHoldAvg60: 50,
  governorCpuPsiRecoveryAvg60: 25,
};

function procMemory(
  memAvailable: number | null,
  overrides: Partial<{
    swapTotal: number;
    swapFree: number;
    psiSomeAvg10: number | null;
    psiFullAvg10: number | null;
    macPressureLevel: 'normal' | 'warn' | 'critical' | null;
    swapGrowsOnDemand: boolean;
  }> = {},
) {
  return {
    memAvailable,
    swapTotal: 8 * GIB,
    swapFree: 8 * GIB,
    psiSomeAvg10: 0,
    psiFullAvg10: 0,
    macPressureLevel: null,
    swapGrowsOnDemand: false,
    ...overrides,
  };
}

describe('classifyMemoryPressure', () => {
  const thresholds = { warningBytes: 4 * GIB, criticalBytes: 2 * GIB };

  it('returns hard below the critical threshold', () => {
    expect(classifyMemoryPressure(1 * GIB, thresholds)).toBe('hard');
  });

  it('returns soft between critical and warning thresholds', () => {
    expect(classifyMemoryPressure(3 * GIB, thresholds)).toBe('soft');
  });

  it('returns ok at or above the warning threshold', () => {
    expect(classifyMemoryPressure(5 * GIB, thresholds)).toBe('ok');
    expect(classifyMemoryPressure(4 * GIB, thresholds)).toBe('ok');
  });
});

describe('nextGovernorMode — hysteresis (PAN-2500 hysteresis-bands)', () => {
  const reserves: GovernorReserves = { softBytes: 8 * GIB, hardBytes: 4 * GIB, recoveryBytes: 12 * GIB };

  it('stays admitting while above SOFT', () => {
    expect(nextGovernorMode(20 * GIB, reserves, 'admitting')).toBe('admitting');
  });

  it('transitions admitting -> holding when it crosses SOFT downward', () => {
    expect(nextGovernorMode(7 * GIB, reserves, 'admitting')).toBe('holding');
  });

  it('transitions to shedding below HARD', () => {
    expect(nextGovernorMode(2 * GIB, reserves, 'admitting')).toBe('shedding');
    expect(nextGovernorMode(2 * GIB, reserves, 'holding')).toBe('shedding');
  });

  it('does not re-admit when it rises past SOFT but stays below RECOVERY (the core hysteresis case)', () => {
    let mode = nextGovernorMode(7 * GIB, reserves, 'admitting');
    expect(mode).toBe('holding');
    mode = nextGovernorMode(9 * GIB, reserves, mode); // above SOFT (8), below RECOVERY (12)
    expect(mode).toBe('holding');
  });

  it('downgrades shedding to holding once above HARD, still without re-admitting', () => {
    expect(nextGovernorMode(5 * GIB, reserves, 'shedding')).toBe('holding');
  });

  it('re-admits only once MemAvailable exceeds RECOVERY', () => {
    expect(nextGovernorMode(11.9 * GIB, reserves, 'holding')).toBe('holding');
    expect(nextGovernorMode(12 * GIB, reserves, 'holding')).toBe('admitting');
  });

  it('produces a stable mode across a threshold-straddling sequence (no oscillation, NFR-2)', () => {
    const sequence = [7.9 * GIB, 8.1 * GIB, 7.8 * GIB, 8.2 * GIB, 7.5 * GIB];
    let mode: 'admitting' | 'holding' | 'shedding' = 'admitting';
    const modes: string[] = [];
    for (const available of sequence) {
      mode = nextGovernorMode(available, reserves, mode);
      modes.push(mode);
    }
    expect(modes.every((m) => m === 'holding')).toBe(true);
  });
});

describe('nextGovernorModeWithRunway — CPU PSI (PAN-4311)', () => {
  const reserves: GovernorReserves = { softBytes: 8 * GIB, hardBytes: 4 * GIB, recoveryBytes: 12 * GIB };
  const thresholds = {
    swapSoftFreePercent: 25,
    swapRecoveryFreePercent: 50,
    psiFullShedAvg10: 1,
    cpuSoftLoadPerCore: 1.5,
    cpuRecoveryLoadPerCore: 1,
    cpuPsiHoldAvg60: 50,
    cpuPsiRecoveryAvg60: 25,
  };
  // Memory at the recovery reserve in every row, so only CPU decides.
  const runway = (psiCpuSomeAvg60: number | null, loadPerCore = 0.1) => ({
    swapTotalBytes: 8 * GIB,
    swapFreeBytes: 8 * GIB,
    psiFullAvg10: 0,
    loadPerCore,
    psiCpuSomeAvg60,
  });

  it('holds an admitting governor at PSI 55 with a cpu trigger', () => {
    expect(nextGovernorModeWithRunway(12 * GIB, reserves, runway(55), thresholds, 'admitting')).toEqual({
      mode: 'holding',
      trigger: {
        kind: 'cpu',
        readingBytes: 0,
        thresholdBytes: 0,
        cpuSignal: 'psi-some-avg60',
        cpuReading: 55,
        cpuThreshold: 50,
      },
    });
  });

  it('stays held at PSI 30 and re-admits at PSI 20', () => {
    expect(nextGovernorModeWithRunway(12 * GIB, reserves, runway(30), thresholds, 'holding').mode).toBe('holding');
    expect(nextGovernorModeWithRunway(12 * GIB, reserves, runway(20), thresholds, 'holding').mode).toBe('admitting');
  });

  it('prefers PSI over a high load per core', () => {
    expect(nextGovernorModeWithRunway(12 * GIB, reserves, runway(10, 3), thresholds, 'admitting').mode)
      .toBe('admitting');
  });

  it('falls back to load per core when PSI is unavailable', () => {
    expect(nextGovernorModeWithRunway(12 * GIB, reserves, runway(null, 1.6), thresholds, 'admitting')).toMatchObject({
      mode: 'holding',
      trigger: { kind: 'cpu', cpuSignal: 'load-per-core', cpuReading: 1.6, cpuThreshold: 1.5 },
    });
  });

  it('names the memory trigger when a soft dip and CPU pressure hold together', () => {
    expect(nextGovernorModeWithRunway(7 * GIB, reserves, runway(55), thresholds, 'admitting')).toMatchObject({
      mode: 'holding',
      trigger: { kind: 'soft-dip' },
    });
  });
});

describe('assessMemoryPressure', () => {
  beforeEach(() => {
    resetGovernorModeForTests();
    readCpuPsiMock.mockResolvedValue({ someAvg10: null, someAvg60: null });
    osMocks.cpus.mockReturnValue([{}, {}, {}, {}]);
    osMocks.loadavg.mockReturnValue([0, 0, 0]);
    loadConfigSyncMock.mockReturnValue({
      config: { resources: GOVERNOR_RESOURCES },
    });
  });

  it('reads MemAvailable via the async proc parser and derives the band from governor reserves', async () => {
    readProcMemoryMock.mockResolvedValue(procMemory(2 * GIB));
    const verdict = await assessMemoryPressure();
    expect(verdict.band).toBe('hard');
    expect(verdict.availableBytes).toBe(2 * GIB);
  });

  it('returns ok when memory is plentiful', async () => {
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB));
    const verdict = await assessMemoryPressure();
    expect(verdict.band).toBe('ok');
  });

  it('cpu saturation holds an admitting governor at soft threshold', async () => {
    osMocks.loadavg.mockReturnValue([6.4, 0, 0]);
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB));

    await expect(assessMemoryPressure()).resolves.toMatchObject({
      band: 'soft',
      loadPerCore: 1.6,
    });
  });

  it('cpu saturation never sheds', async () => {
    osMocks.loadavg.mockReturnValue([40, 0, 0]);
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB));

    expect((await assessMemoryPressure()).band).toBe('soft');
  });

  it('held governor re-admits only below cpu recovery', async () => {
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB));
    osMocks.loadavg.mockReturnValue([6.4, 0, 0]);
    expect((await assessMemoryPressure()).band).toBe('soft');

    osMocks.loadavg.mockReturnValue([4.8, 0, 0]);
    expect((await assessMemoryPressure()).band).toBe('soft');

    osMocks.loadavg.mockReturnValue([3.6, 0, 0]);
    expect((await assessMemoryPressure()).band).toBe('ok');
  });

  it('calm memory PSI does not bypass CPU recovery', async () => {
    vi.useFakeTimers();
    try {
      readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB));
      osMocks.loadavg.mockReturnValue([6.4, 0, 0]);
      expect((await assessMemoryPressure()).band).toBe('soft');

      await vi.advanceTimersByTimeAsync(600_000);
      osMocks.loadavg.mockReturnValue([4.8, 0, 0]);
      expect((await assessMemoryPressure()).band).toBe('soft');
    } finally {
      vi.useRealTimers();
    }
  });

  it('records the CPU PSI reading and trigger when CPU pressure holds (PAN-4311)', async () => {
    readCpuPsiMock.mockResolvedValue({ someAvg10: 70, someAvg60: 55 });
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB));

    await expect(assessMemoryPressure()).resolves.toMatchObject({
      band: 'soft',
      psiCpuSomeAvg10: 70,
      psiCpuSomeAvg60: 55,
      trigger: { kind: 'cpu', cpuSignal: 'psi-some-avg60', cpuReading: 55, cpuThreshold: 50 },
    });
  });

  it('re-admits a CPU hold on calm memory PSI only after the calm window, once CPU PSI is below recovery (PAN-4311)', async () => {
    vi.useFakeTimers();
    try {
      // Memory between SOFT and RECOVERY: memory alone would keep holding.
      readProcMemoryMock.mockResolvedValue(procMemory(9 * GIB));
      readCpuPsiMock.mockResolvedValue({ someAvg10: 60, someAvg60: 55 });
      expect((await assessMemoryPressure()).band).toBe('soft');

      readCpuPsiMock.mockResolvedValue({ someAvg10: 10, someAvg60: 20 });
      expect((await assessMemoryPressure()).band).toBe('soft');

      await vi.advanceTimersByTimeAsync(599_000);
      expect((await assessMemoryPressure()).band).toBe('soft');

      await vi.advanceTimersByTimeAsync(1_000);
      await expect(assessMemoryPressure()).resolves.toMatchObject({ band: 'ok', trigger: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it('swapless box still evaluates cpu', async () => {
    osMocks.loadavg.mockReturnValue([8, 0, 0]);
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB, {
      swapTotal: 0,
      swapFree: 0,
    }));

    expect((await assessMemoryPressure()).band).toBe('soft');
  });

  it('holds across successive calls per the hysteresis state machine', async () => {
    readProcMemoryMock.mockResolvedValue(procMemory(7 * GIB));
    expect((await assessMemoryPressure()).band).toBe('soft');
    readProcMemoryMock.mockResolvedValue(procMemory(9 * GIB)); // above soft, below recovery
    expect((await assessMemoryPressure()).band).toBe('soft'); // still holding, not ok
    readProcMemoryMock.mockResolvedValue(procMemory(13 * GIB)); // above recovery
    expect((await assessMemoryPressure()).band).toBe('ok');
  });

  it('records the MemAvailable reading that triggered a soft hold', async () => {
    readProcMemoryMock.mockResolvedValue(procMemory(7 * GIB));

    await expect(assessMemoryPressure()).resolves.toMatchObject({
      trigger: {
        kind: 'soft-dip',
        readingBytes: 7 * GIB,
        thresholdBytes: 8 * GIB,
        at: expect.any(Number),
      },
    });
  });

  it('records the MemAvailable reading that triggered hard shedding', async () => {
    readProcMemoryMock.mockResolvedValue(procMemory(2 * GIB));

    await expect(assessMemoryPressure()).resolves.toMatchObject({
      trigger: {
        kind: 'hard',
        readingBytes: 2 * GIB,
        thresholdBytes: 4 * GIB,
        at: expect.any(Number),
      },
    });
  });

  it('records the swap reading that triggered PSI-backed shedding', async () => {
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB, {
      swapFree: 1 * GIB,
      psiFullAvg10: 2,
    }));

    await expect(assessMemoryPressure()).resolves.toMatchObject({
      trigger: {
        kind: 'swap-psi',
        readingBytes: 1 * GIB,
        thresholdBytes: 2 * GIB,
        at: expect.any(Number),
      },
    });
  });

  it('records the swap reading that triggered a hold when PSI is unavailable', async () => {
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB, {
      swapFree: 1 * GIB,
      psiFullAvg10: null,
    }));

    await expect(assessMemoryPressure()).resolves.toMatchObject({
      trigger: {
        kind: 'psi-unavailable',
        readingBytes: 1 * GIB,
        thresholdBytes: 2 * GIB,
        at: expect.any(Number),
      },
    });
  });

  it('updates trigger provenance when the trigger kind changes during a hold', async () => {
    readProcMemoryMock.mockResolvedValueOnce(procMemory(7 * GIB));
    expect((await assessMemoryPressure()).trigger?.kind).toBe('soft-dip');

    readProcMemoryMock.mockResolvedValue(procMemory(2 * GIB));
    await expect(assessMemoryPressure()).resolves.toMatchObject({
      trigger: { kind: 'hard', readingBytes: 2 * GIB, thresholdBytes: 4 * GIB },
    });
  });

  it('clears trigger provenance when the governor re-admits', async () => {
    readProcMemoryMock.mockResolvedValueOnce(procMemory(7 * GIB));
    expect((await assessMemoryPressure()).trigger?.kind).toBe('soft-dip');

    readProcMemoryMock.mockResolvedValue(procMemory(13 * GIB));
    expect((await assessMemoryPressure()).trigger).toBeNull();
  });

  it('re-admits above the soft reserve after PSI stays calm for the configured window', async () => {
    vi.useFakeTimers();
    try {
      readProcMemoryMock.mockResolvedValueOnce(procMemory(7 * GIB));
      expect((await assessMemoryPressure()).band).toBe('soft');

      await vi.advanceTimersByTimeAsync(600_000);
      readProcMemoryMock.mockResolvedValue(procMemory(9 * GIB));
      await expect(assessMemoryPressure()).resolves.toMatchObject({ band: 'ok', trigger: null });
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays holding below recovery while PSI is not calm', async () => {
    vi.useFakeTimers();
    try {
      readProcMemoryMock.mockResolvedValueOnce(procMemory(7 * GIB, { psiFullAvg10: 0.3 }));
      expect((await assessMemoryPressure()).band).toBe('soft');

      await vi.advanceTimersByTimeAsync(600_000);
      readProcMemoryMock.mockResolvedValue(procMemory(9 * GIB, { psiFullAvg10: 0.3 }));
      expect((await assessMemoryPressure()).band).toBe('soft');

      readProcMemoryMock.mockResolvedValue(procMemory(13 * GIB, { psiFullAvg10: 0.3 }));
      expect((await assessMemoryPressure()).band).toBe('ok');
    } finally {
      vi.useRealTimers();
    }
  });

  it('requires a fresh calm window after an early re-admit and a second dip', async () => {
    vi.useFakeTimers();
    try {
      readProcMemoryMock.mockResolvedValueOnce(procMemory(7 * GIB));
      expect((await assessMemoryPressure()).band).toBe('soft');
      await vi.advanceTimersByTimeAsync(600_000);
      readProcMemoryMock.mockResolvedValueOnce(procMemory(9 * GIB));
      expect((await assessMemoryPressure()).band).toBe('ok');

      readProcMemoryMock.mockResolvedValueOnce(procMemory(7 * GIB));
      expect((await assessMemoryPressure()).band).toBe('soft');
      await vi.advanceTimersByTimeAsync(599_999);
      readProcMemoryMock.mockResolvedValueOnce(procMemory(9 * GIB));
      expect((await assessMemoryPressure()).band).toBe('soft');
      await vi.advanceTimersByTimeAsync(1);
      readProcMemoryMock.mockResolvedValue(procMemory(9 * GIB));
      expect((await assessMemoryPressure()).band).toBe('ok');
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not count calm PSI time accumulated before a new pressure hold', async () => {
    vi.useFakeTimers();
    try {
      readProcMemoryMock.mockResolvedValueOnce(procMemory(20 * GIB));
      expect((await assessMemoryPressure()).band).toBe('ok');
      await vi.advanceTimersByTimeAsync(600_000);

      readProcMemoryMock.mockResolvedValueOnce(procMemory(7 * GIB));
      expect((await assessMemoryPressure()).band).toBe('soft');
      readProcMemoryMock.mockResolvedValueOnce(procMemory(9 * GIB));
      expect((await assessMemoryPressure()).band).toBe('soft');

      await vi.advanceTimersByTimeAsync(600_000);
      readProcMemoryMock.mockResolvedValue(procMemory(9 * GIB));
      expect((await assessMemoryPressure()).band).toBe('ok');
    } finally {
      vi.useRealTimers();
    }
  });

  it('records the active swap recovery threshold after admissions are already held', async () => {
    readProcMemoryMock.mockResolvedValueOnce(procMemory(7 * GIB));
    expect((await assessMemoryPressure()).trigger?.kind).toBe('soft-dip');

    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB, {
      swapFree: 3 * GIB,
      psiFullAvg10: 2,
    }));
    await expect(assessMemoryPressure()).resolves.toMatchObject({
      trigger: {
        kind: 'swap-psi',
        readingBytes: 3 * GIB,
        thresholdBytes: 4 * GIB,
      },
    });
  });

  it('admits when swap is full but PSI shows no stalls (swap residency is not pressure)', async () => {
    // Operator-approved correction (PAN-3485 follow-up): full-but-idle swap
    // with PSI 0.00 must NOT hold admissions — pages swapped during a leak era
    // sit unused for weeks, and holding for them wedges the whole pipeline.
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB, {
      swapFree: 0,
    }));

    expect((await assessMemoryPressure()).band).toBe('ok');
  });

  it('still sheds when full swap comes with live memory stalls', async () => {
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB, {
      swapFree: 0,
      psiFullAvg10: 2.5,
    }));

    expect((await assessMemoryPressure()).band).toBe('hard');
  });

  it('keeps the swap-recovery hysteresis only while PSI is unavailable', async () => {
    // PSI null = cannot prove safety → the conservative hold with its
    // swap-recovery threshold still applies.
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB, {
      swapFree: 1 * GIB,
      psiFullAvg10: null,
    }));
    expect((await assessMemoryPressure()).band).toBe('soft');

    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB, {
      swapFree: 3 * GIB,
      psiFullAvg10: null,
    }));
    expect((await assessMemoryPressure()).band).toBe('soft');

    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB, {
      swapFree: 4 * GIB,
      psiFullAvg10: null,
    }));
    expect((await assessMemoryPressure()).band).toBe('ok');
  });

  it('sheds when low swap is accompanied by full memory stalls', async () => {
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB, {
      swapFree: 0,
      psiFullAvg10: 1,
    }));

    expect((await assessMemoryPressure()).band).toBe('hard');
  });

  it('holds instead of shedding when PSI is unavailable', async () => {
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB, {
      swapFree: 0,
      psiFullAvg10: null,
    }));

    expect((await assessMemoryPressure()).band).toBe('soft');
  });

  it('preserves RAM-only behavior when the host has no configured swap', async () => {
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB, {
      swapTotal: 0,
      swapFree: 0,
      psiFullAvg10: 10,
    }));

    expect((await assessMemoryPressure()).band).toBe('ok');
  });

  it('returns swap and PSI evidence in the verdict', async () => {
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB, {
      swapFree: 2 * GIB,
      psiSomeAvg10: 0.5,
      psiFullAvg10: 0.25,
    }));

    await expect(assessMemoryPressure()).resolves.toMatchObject({
      swapTotalBytes: 8 * GIB,
      swapFreeBytes: 2 * GIB,
      psiSomeAvg10: 0.5,
      psiFullAvg10: 0.25,
    });
  });

  it('caches the verdict for synchronous consumers (PAN-2500 specialist-budget)', async () => {
    expect(getCachedMemoryVerdict()).toBeNull();
    readProcMemoryMock.mockResolvedValue(procMemory(2 * GIB));
    const verdict = await assessMemoryPressure();
    expect(getCachedMemoryVerdict()).toEqual(verdict);
    expect(getCachedMemoryVerdict()?.trigger).toEqual(verdict.trigger);
  });

  it('darwin: ignores low swap when pressure is normal and available memory is above SOFT', async () => {
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB, {
      swapFree: 0,
      psiFullAvg10: null,
      macPressureLevel: 'normal',
      swapGrowsOnDemand: true,
    }));

    await expect(assessMemoryPressure()).resolves.toMatchObject({
      band: 'ok',
      trigger: null,
    });
  });

  it('darwin: sheds on critical kernel pressure even above the HARD reserve', async () => {
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB, {
      macPressureLevel: 'critical',
      swapGrowsOnDemand: true,
    }));

    await expect(assessMemoryPressure()).resolves.toMatchObject({
      band: 'hard',
      trigger: {
        kind: 'mac-pressure-critical',
        readingBytes: 20 * GIB,
        thresholdBytes: 4 * GIB,
      },
    });
  });

  describe('unknown available memory on macOS (PAN-7076)', () => {
    const unknown = (macPressureLevel: 'normal' | 'warn' | 'critical' | null = 'normal') =>
      procMemory(null, { psiFullAvg10: null, macPressureLevel, swapGrowsOnDemand: true });

    it('neither starts a hold nor lets an automatic resume through', async () => {
      readProcMemoryMock.mockResolvedValue(unknown());
      const verdict = await assessMemoryPressure();
      expect(verdict).toMatchObject({ band: 'ok', availableBytes: null, trigger: null });
      expect(automaticResumeBand(verdict)).toBe('unknown');
      expect(automaticResumeBand({ band: 'ok', availableBytes: 20 * GIB })).toBe('ok');
    });

    it('does not end a hold, and a reading below the recovery reserve still holds afterwards', async () => {
      readProcMemoryMock.mockResolvedValueOnce(procMemory(7 * GIB, { psiFullAvg10: null, macPressureLevel: 'warn', swapGrowsOnDemand: true }));
      expect((await assessMemoryPressure()).band).toBe('soft');
      readProcMemoryMock.mockResolvedValueOnce(unknown());
      expect(await assessMemoryPressure()).toMatchObject({ band: 'soft', trigger: { kind: 'soft-dip' } });
      readProcMemoryMock.mockResolvedValueOnce(procMemory(10 * GIB, { psiFullAvg10: null, macPressureLevel: 'warn', swapGrowsOnDemand: true }));
      expect((await assessMemoryPressure()).band).toBe('soft');
    });

    it('still sheds on the kernel critical level, without inventing a reading', async () => {
      readProcMemoryMock.mockResolvedValue(unknown('critical'));
      await expect(assessMemoryPressure()).resolves.toMatchObject({
        band: 'hard',
        availableBytes: null,
        trigger: { kind: 'mac-pressure-critical', readingBytes: null },
      });
    });
  });

  it('darwin: re-admits a held governor once pressure stays normal for the calm window', async () => {
    vi.useFakeTimers();
    try {
      readProcMemoryMock.mockResolvedValueOnce(procMemory(7 * GIB, {
        psiFullAvg10: null,
        macPressureLevel: 'normal',
        swapGrowsOnDemand: true,
      }));
      expect((await assessMemoryPressure()).band).toBe('soft');

      await vi.advanceTimersByTimeAsync(600_000);
      readProcMemoryMock.mockResolvedValue(procMemory(9 * GIB, {
        psiFullAvg10: null,
        macPressureLevel: 'normal',
        swapGrowsOnDemand: true,
      }));
      await expect(assessMemoryPressure()).resolves.toMatchObject({ band: 'ok', trigger: null });
    } finally {
      vi.useRealTimers();
    }
  });
});

function stack(issueId: string, memoryBytes: number): ResourceStack {
  return {
    id: issueId,
    issueId,
    issueTitle: issueId,
    composeProject: `feature-${issueId.toLowerCase()}`,
    serviceCount: 1,
    services: [{ id: issueId, name: `${issueId}-svc`, memoryUsage: memoryBytes }] as StackContainerResource[],
    aggregates: { cpuPercent: 0, memoryBytes, diskBytes: 0 },
    phase: 'work',
  };
}



describe('canAdmit (PAN-2500 footprint-budget)', () => {
  beforeEach(() => {
    loadConfigSyncMock.mockReturnValue({
      config: { resources: GOVERNOR_RESOURCES },
    });
  });

  it('defers an agent whose footprint would exceed MemAvailable minus the SOFT reserve, even with a free count slot (PRD AC-3)', () => {
    // 20GB available, 8GB soft reserve -> 12GB budget. A 13GB footprint does not fit.
    expect(canAdmit(13 * GIB, 20 * GIB)).toBe(false);
    expect(canAdmit(10 * GIB, 20 * GIB)).toBe(true);
  });

  it('admits N agents whose summed footprint fits the free budget and defers the N+1th', () => {
    let availableBytes = 28 * GIB; // soft reserve is 8GB -> 20GB budget
    const footprintEach = 5 * GIB;
    let admitted = 0;
    for (let i = 0; i < 5; i++) {
      if (!canAdmit(footprintEach, availableBytes)) break;
      admitted++;
      availableBytes -= footprintEach;
    }
    expect(admitted).toBe(4); // 4 * 5GB = 20GB budget exactly; the 5th has nothing left
  });
});

function mergedStack(issueId: string, memoryBytes: number, serviceId = `${issueId.toLowerCase()}-svc-1`): ResourceStack {
  return {
    id: issueId,
    issueId,
    issueTitle: issueId,
    composeProject: `feature-${issueId.toLowerCase()}`,
    serviceCount: 1,
    services: [{ id: serviceId, name: serviceId, memoryUsage: memoryBytes, status: 'running' }] as StackContainerResource[],
    aggregates: { cpuPercent: 0, memoryBytes, diskBytes: 0 },
    state: 'merged',
  };
}

describe('selectStackShedCandidates (PAN-2500 tiered-eviction)', () => {
  it('selects merged/closed stacks with no live agent referencing them, via buildReclaimPayload (never re-derived)', () => {
    const stacks = [mergedStack('PAN-1', 2 * GIB), { ...mergedStack('PAN-2', 1 * GIB), state: 'working' as const }];
    const result = selectStackShedCandidates(stacks, []);
    expect(result.map((s) => s.issueId)).toEqual(['PAN-1']);
  });

  it('excludes a merged stack whose issue still has a live agent session', () => {
    const stacks = [mergedStack('PAN-1', 2 * GIB)];
    const result = selectStackShedCandidates(stacks, [{ issueId: 'PAN-1', hasLiveTmuxSession: true }]);
    expect(result).toEqual([]);
  });
});

describe('selectAgentToPause (PAN-2500 tiered-eviction)', () => {
  const agents = [
    { id: 'agent-pan-1', issueId: 'PAN-1', startedBy: 'flywheel:conv-flywheel' },
    { id: 'agent-pan-2', issueId: 'PAN-2', startedBy: undefined }, // operator-started
  ];

  it('never selects an operator-attached (startedBy not flywheel:-provenanced) agent when exemptOperatorStarted is true', () => {
    const result = selectAgentToPause(agents, () => true, true);
    expect(result?.id).toBe('agent-pan-1');
  });

  it('only selects an idle agent', () => {
    const result = selectAgentToPause(agents, (id) => id === 'agent-pan-2', true);
    // agent-pan-2 is idle but operator-started (exempt) -> no eligible candidate
    expect(result).toBeNull();
  });

  it('considers all candidates when exemptOperatorStarted is false', () => {
    const result = selectAgentToPause(agents, (id) => id === 'agent-pan-2', false);
    expect(result?.id).toBe('agent-pan-2');
  });

  it('exempts a planning-auto-handoff agent even carrying a legacy flywheelRunId field (PAN-3634)', () => {
    const result = selectAgentToPause(
      [{ id: 'agent-planning-handoff', issueId: 'PAN-92', startedBy: 'planning-auto-handoff', flywheelRunId: 'RUN-92' } as never],
      () => true,
      true,
    );
    expect(result).toBeNull();
  });

  it('selects an idle agent with startedBy flywheel:conv-flywheel (PAN-3634)', () => {
    const result = selectAgentToPause(
      [{ id: 'agent-flywheel', issueId: 'PAN-93', startedBy: 'flywheel:conv-flywheel' }],
      () => true,
      true,
    );
    expect(result?.id).toBe('agent-flywheel');
  });
});

describe('shed() (PAN-2500 tiered-eviction integration)', () => {
  beforeEach(() => {
    resetGovernorModeForTests();
    loadConfigSyncMock.mockReturnValue({
      config: { resources: GOVERNOR_RESOURCES },
    });
    loadCloisterConfigSyncMock.mockReturnValue({ concurrency: { exempt_operator_started: true } });
    execFileMock.mockClear();
    setAgentPausedMock.mockClear();
    stopAgentMock.mockClear();
    logDeaconEventMock.mockClear();
    listLiveAgentIdsMock.mockReset();
    listLiveAgentIdsMock.mockResolvedValue(new Set(['agent-pan-3', 'agent-operator']));
  });

  it('stops both merged stacks first, then pauses the idle agent only if still HARD afterward (PRD AC-4)', async () => {
    getStatsMock.mockReturnValue([]); // stacks come from getResourceStacks(containers); stub via direct override below
    const stacks = [mergedStack('PAN-1', 1 * GIB, 'pan-1-svc'), mergedStack('PAN-2', 1 * GIB, 'pan-2-svc')];
    vi.spyOn(await import('../../../../src/dashboard/server/routes/resources/stacks.js'), 'getResourceStacks').mockResolvedValue(stacks);

    listRunningAgentsMock.mockReturnValue([
      { id: 'agent-pan-3', issueId: 'PAN-3', role: 'work', tmuxActive: true, startedBy: 'flywheel:conv-flywheel' },
    ]);
    getAgentRuntimeStateSyncMock.mockReturnValue({ state: 'idle' });
    // First assess (after stacks): still hard. Second (after pausing the agent): clears to ok.
    readProcMemoryMock.mockResolvedValueOnce(procMemory(1 * GIB)).mockResolvedValue(procMemory(20 * GIB));

    const result = await shed();

    expect(result.stoppedStacks.sort()).toEqual(['PAN-1', 'PAN-2']);
    expect(execFileMock).toHaveBeenCalledWith('docker', ['stop', '--time', '30', 'pan-1-svc'], expect.anything(), expect.anything());
    expect(execFileMock).toHaveBeenCalledWith('docker', ['stop', '--time', '30', 'pan-2-svc'], expect.anything(), expect.anything());
    expect(execFileMock).not.toHaveBeenCalledWith('docker', expect.arrayContaining(['pause']), expect.anything(), expect.anything());
    expect(result.pausedAgents).toEqual(['agent-pan-3']);
    expect(setAgentPausedMock).toHaveBeenCalledWith('agent-pan-3', expect.stringContaining('[governor-slot]'), true);
    expect(stopAgentMock).toHaveBeenCalledWith('agent-pan-3');
    // PAN-7055: one line per thing shed; no reading existed before the first assess.
    expect(logDeaconEventMock.mock.calls.map(([line]) => line)).toEqual([
      '[deacon] memory-shed: stopping the Docker stack of PAN-1: its issue is merged (unknown available before)',
      '[deacon] memory-shed: stopping the Docker stack of PAN-2: its issue is merged (unknown available before)',
      '[deacon] memory-shed: paused agent-pan-3: it was the next idle work agent (1.0 GiB available before)',
    ]);
  });

  it('never sheds an operator-attached (startedBy not flywheel:-provenanced) agent even under sustained HARD pressure', async () => {
    vi.spyOn(await import('../../../../src/dashboard/server/routes/resources/stacks.js'), 'getResourceStacks').mockResolvedValue([]);
    listRunningAgentsMock.mockReturnValue([
      { id: 'agent-operator', issueId: 'PAN-4', role: 'work', tmuxActive: true, startedBy: undefined },
    ]);
    getAgentRuntimeStateSyncMock.mockReturnValue({ state: 'idle' });
    readProcMemoryMock.mockResolvedValue(procMemory(1 * GIB)); // stays hard forever

    const result = await shed();

    expect(result.pausedAgents).toEqual([]);
    expect(setAgentPausedMock).not.toHaveBeenCalled();
    expect(logDeaconEventMock.mock.calls).toEqual([
      ['[deacon] memory-shed: nothing: no merged stack and no idle session was eligible (1.0 GiB available before)'],
    ]);
  });

  it('pauses a live Herdr agent (tmuxActive false) and protects its merged stack (#4109)', async () => {
    const stacks = [mergedStack('PAN-5', 1 * GIB, 'pan-5-svc'), mergedStack('PAN-6', 1 * GIB, 'pan-6-svc')];
    vi.spyOn(await import('../../../../src/dashboard/server/routes/resources/stacks.js'), 'getResourceStacks').mockResolvedValue(stacks);
    listLiveAgentIdsMock.mockResolvedValue(new Set(['agent-pan-5']));
    listRunningAgentsMock.mockReturnValue([
      { id: 'agent-pan-5', issueId: 'PAN-5', role: 'work', tmuxActive: false, startedBy: 'flywheel:conv-flywheel' },
    ]);
    getAgentRuntimeStateSyncMock.mockReturnValue({ state: 'idle' });
    readProcMemoryMock.mockResolvedValueOnce(procMemory(1 * GIB)).mockResolvedValue(procMemory(20 * GIB));

    const result = await shed();

    expect(result.stoppedStacks).toEqual(['PAN-6']);
    expect(execFileMock).not.toHaveBeenCalledWith('docker', ['stop', '--time', '30', 'pan-5-svc'], expect.anything(), expect.anything());
    expect(result.pausedAgents).toEqual(['agent-pan-5']);
    expect(stopAgentMock).toHaveBeenCalledWith('agent-pan-5');
  });

  it('with an unreadable inventory, still sheds unprotected merged stacks, protects running rows, and pauses nothing (#4109)', async () => {
    const stacks = [mergedStack('PAN-7', 1 * GIB, 'pan-7-svc'), mergedStack('PAN-8', 1 * GIB, 'pan-8-svc')];
    vi.spyOn(await import('../../../../src/dashboard/server/routes/resources/stacks.js'), 'getResourceStacks').mockResolvedValue(stacks);
    listLiveAgentIdsMock.mockResolvedValue(null);
    listRunningAgentsMock.mockReturnValue([
      { id: 'agent-pan-7', issueId: 'PAN-7', role: 'work', status: 'running', tmuxActive: true, startedBy: 'flywheel:conv-flywheel' },
      { id: 'agent-pan-8', issueId: 'PAN-8', role: 'work', status: 'stopped', tmuxActive: false, startedBy: 'flywheel:conv-flywheel' },
    ]);
    getAgentRuntimeStateSyncMock.mockReturnValue({ state: 'idle' });
    readProcMemoryMock.mockResolvedValue(procMemory(1 * GIB)); // stays hard

    const result = await shed();

    expect(result.stoppedStacks).toEqual(['PAN-8']);
    expect(execFileMock).not.toHaveBeenCalledWith('docker', ['stop', '--time', '30', 'pan-7-svc'], expect.anything(), expect.anything());
    expect(result.pausedAgents).toEqual([]);
    expect(setAgentPausedMock).not.toHaveBeenCalled();
    expect(stopAgentMock).not.toHaveBeenCalled();
  });

  it('protects the stack of a running row the readable inventory does not list (legacy tmux agent) (#4109)', async () => {
    const stacks = [mergedStack('PAN-9', 1 * GIB, 'pan-9-svc')];
    vi.spyOn(await import('../../../../src/dashboard/server/routes/resources/stacks.js'), 'getResourceStacks').mockResolvedValue(stacks);
    listLiveAgentIdsMock.mockResolvedValue(new Set());
    listRunningAgentsMock.mockReturnValue([
      { id: 'agent-pan-9', issueId: 'PAN-9', role: 'work', status: 'running', tmuxActive: true, startedBy: 'flywheel:conv-flywheel' },
    ]);
    readProcMemoryMock.mockResolvedValue(procMemory(20 * GIB));

    const result = await shed();

    expect(result.stoppedStacks).toEqual([]);
  });
});

describe('assessMemoryPressure with a Windows reading (PAN-8335)', () => {
  beforeEach(() => {
    resetGovernorModeForTests();
    readCpuPsiMock.mockResolvedValue({ someAvg10: null, someAvg60: null });
    osMocks.cpus.mockReturnValue([{}, {}, {}, {}]);
    // A load that would hold on Linux: Windows has no load, so it must not count.
    osMocks.loadavg.mockReturnValue([40, 0, 0]);
    osMocks.platform.mockReturnValue('win32');
    loadConfigSyncMock.mockReturnValue({ config: { resources: GOVERNOR_RESOURCES } });
  });

  afterEach(async () => {
    const actual = await vi.importActual<typeof import('node:os')>('node:os');
    osMocks.platform.mockImplementation(actual.platform);
  });

  it.each([
    { free: 20, band: 'ok' },
    { free: 7, band: 'soft' },
    { free: 2, band: 'hard' },
  ])('returns band $band with $free GiB free', async ({ free, band }) => {
    readProcMemoryMock.mockResolvedValue(windowsMemorySnapshot(64 * GIB, free * GIB));

    const verdict = await assessMemoryPressure();

    expect(verdict.band).toBe(band);
    expect(verdict.loadPerCore).toBeNull();
    expect(verdict.swapTotalBytes).toBeUndefined();
    expect(verdict.swapFreeBytes).toBeUndefined();
    expect(verdict.trigger?.kind).not.toBe('psi-unavailable');
  });

  it('is unknown to an automatic resume when the reading failed', async () => {
    readProcMemoryMock.mockResolvedValue(windowsMemorySnapshot(64 * GIB, 0));

    const verdict = await assessMemoryPressure();

    expect(verdict.availableBytes).toBeNull();
    expect(automaticResumeBand(verdict)).toBe('unknown');
  });
});
