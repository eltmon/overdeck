import type { SystemHealthSnapshot as AcceptedSystemHealthSnapshot } from '@overdeck/contracts';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../../../src/dashboard/server/services/dashboard-poll-snapshots.js', () => ({
  getAgentCostStatsSnapshot: async () => [],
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
// PAN-5843: cpu.load reads the real node:os loadavg(); pin it so this
// full-payload test can assert an exact value.
vi.mock('node:os', async (importOriginal) => ({
  ...await importOriginal<typeof import('node:os')>(),
  loadavg: () => [1.1, 2.2, 3.3],
}));

import {
  getResourcesEffect,
  mapSpawnGateDecision,
  resetSpawnGateHealthEvidenceReaderForTests,
  setSpawnGateHealthEvidenceReaderForTests,
} from '../../../../src/dashboard/server/routes/resources.js';
import { spawnGuardrailResourcesHint } from '../../../../src/dashboard/server/routes/agents/spawn.js';
import type { SpawnGuardrailDecision } from '../../../../src/dashboard/server/routes/agents/shared.js';
import type { SystemHealthSnapshot as CompatibilitySystemHealthSnapshot } from '../../../../src/dashboard/server/services/system-health-service.js';

const GIB = 1024 ** 3;

afterEach(() => {
  resetSpawnGateHealthEvidenceReaderForTests();
});

describe('resources spawn gate payload', () => {
  it('maps a clean spawn guardrail decision to the accepted open admission state', () => {
    expect(mapSpawnGateDecision(
      decision({ status: 200 }),
      acceptedHealthFixture(),
    )).toMatchObject({
      state: 'open',
      reason: '',
      reasons: [],
      admittedWorkAgentCount: 1,
    });
  });

  it('keeps soft admission separate from healthy host pressure', () => {
    const accepted = acceptedHealthFixture({
      admission: {
        state: 'soft',
        availableMemoryBytes: 6 * GIB,
        admittedWorkAgentCount: 7,
        reasons: [{
          code: 'admission.memory.headroom.soft',
          domain: 'admission',
          severity: 'warning',
          message: 'Available RAM is tight (6 GB).',
        }],
      },
    });

    expect(accepted.host.state).toBe('healthy');
    expect(mapSpawnGateDecision(decision({ status: 200 }), accepted)).toMatchObject({
      state: 'soft',
      reason: 'Available RAM is tight (6 GB).',
      admittedWorkAgentCount: 7,
      reasons: [{
        code: 'admission.memory.headroom.soft',
        domain: 'admission',
      }],
    });
  });

  it('projects display and admission evidence from one atomic health assessment', async () => {
    const accepted = acceptedHealthFixture({
      host: {
        state: 'healthy',
        platform: 'linux',
        reasons: [],
        metrics: {
          ...acceptedHealthFixture().host.metrics,
          cpuPercent: 42.4,
          loadAverage1m: 1.1,
          usedMemoryBytes: 10 * GIB,
          availableMemoryBytes: 6 * GIB,
          swapUsedBytes: 3 * GIB,
          swapTotalBytes: 8 * GIB,
        },
      },
      admission: {
        state: 'soft',
        availableMemoryBytes: 6 * GIB,
        admittedWorkAgentCount: 4,
        reasons: [{
          code: 'admission.memory.headroom.soft',
          domain: 'admission',
          severity: 'warning',
          message: 'Available RAM is tight (6 GB).',
        }],
      },
    });
    let evidenceReads = 0;
    setSpawnGateHealthEvidenceReaderForTests(async () => {
      evidenceReads++;
      return {
        accepted,
        compatibility: compatibilityHealthFixture(),
      };
    });

    const response = await Effect.runPromise(getResourcesEffect());
    const body = await readJsonBody(response);

    expect(evidenceReads).toBe(1);
    expect(body.hostVitals).toMatchObject({
      cpu: { percent: 42.4, load: [1.1, 2.2, 3.3] },
      mem: {
        usedBytes: 10 * GIB,
        availableBytes: 6 * GIB,
        swapUsedBytes: 3 * GIB,
        swapTotalBytes: 8 * GIB,
      },
    });
    expect(body.spawnGate).toMatchObject({
      state: 'soft',
      reason: 'Available RAM is tight (6 GB).',
      admittedWorkAgentCount: 4,
      reasons: [{ code: 'admission.memory.headroom.soft' }],
    });
  });

  it('shows what a start would do on a Mac whose available memory is unknown (PAN-7076)', () => {
    const accepted = (platform: 'darwin' | 'linux') => acceptedHealthFixture({
      host: { ...acceptedHealthFixture().host, platform },
      admission: { ...acceptedHealthFixture().admission, state: 'unavailable', availableMemoryBytes: null },
    });
    expect(mapSpawnGateDecision(decision({ status: 200 }), accepted('darwin')).state).toBe('open');
    expect(mapSpawnGateDecision(decision({ blocked: true, status: 429 }), accepted('darwin')).state).toBe('blocked');
    expect(mapSpawnGateDecision(decision({ blocked: true, status: 503 }), accepted('darwin')).state).toBe('unavailable');
    expect(mapSpawnGateDecision(decision({ status: 200 }), accepted('linux')).state).toBe('unavailable');
  });

  it('reports a null admitted count when the accepted admission carries admission.work_agents.unavailable (PAN-6177)', () => {
    const accepted = acceptedHealthFixture({
      admission: {
        state: 'unavailable',
        availableMemoryBytes: 8 * GIB,
        admittedWorkAgentCount: 0,
        reasons: [{
          code: 'admission.work_agents.unavailable',
          domain: 'admission',
          severity: 'info',
          message: 'The agent inventory did not answer in time.',
        }],
      },
    });

    expect(mapSpawnGateDecision(decision({ status: 200 }), accepted)).toMatchObject({
      state: 'unavailable',
      admittedWorkAgentCount: null,
    });

    const stale = decision({
      blocked: true,
      status: 503,
      error: 'System health evidence is stale: System health collection failed.',
    });
    stale.health.freshness = {
      status: 'stale',
      observedAt: '2026-07-17T04:01:00.000Z',
      reason: {
        code: 'host.sampler.collection_failed',
        domain: 'host',
        severity: 'critical',
        message: 'System health collection failed.',
      },
    };
    expect(mapSpawnGateDecision(stale, accepted)).toMatchObject({
      state: 'unavailable',
      stale: true,
      admittedWorkAgentCount: null,
    });
  });

  it('does not expose an open spawn gate from stale compatibility evidence', async () => {
    const compatibility = compatibilityHealthFixture();
    compatibility.freshness = {
      status: 'stale',
      observedAt: '2026-07-17T04:01:00.000Z',
      reason: {
        code: 'host.sampler.collection_failed',
        domain: 'host',
        severity: 'critical',
        message: 'System health collection failed.',
      },
    };
    setSpawnGateHealthEvidenceReaderForTests(async () => ({
      accepted: acceptedHealthFixture(),
      compatibility,
    }));

    const response = await Effect.runPromise(getResourcesEffect());
    const body = await readJsonBody(response);

    expect(body.spawnGate).toMatchObject({
      state: 'unavailable',
      reason: 'System health evidence is stale: System health collection failed.',
      reasons: [{
        code: 'admission.snapshot.stale',
        domain: 'admission',
        severity: 'critical',
      }],
      warnings: [{
        code: 'health_snapshot_unavailable',
        severity: 'critical',
      }],
      pressure: 0,
      stale: true,
    });
  });

  it('does not let accepted display state disable a blocking enforcement decision', () => {
    const result = mapSpawnGateDecision(decision({
      blocked: true,
      status: 429,
      error: 'Available RAM is critically low.',
      warnings: [{
        severity: 'critical',
        code: 'memory_pressure',
        message: 'Available RAM is critically low.',
      }],
    }), acceptedHealthFixture());

    expect(result).toMatchObject({
      state: 'blocked',
      reason: 'Available RAM is critically low.',
      pressure: 100,
      reasons: [{
        domain: 'admission',
        severity: 'critical',
        code: 'memory_pressure',
      }],
      warnings: [{
        severity: 'critical',
        code: 'memory_pressure',
      }],
    });
  });

  it('continues enforcing canonical memory limits with structured reasons', async () => {
    const compatibility = compatibilityHealthFixture();
    compatibility.summary.availableMemoryBytes = GIB;
    setSpawnGateHealthEvidenceReaderForTests(async () => ({
      accepted: acceptedHealthFixture(),
      compatibility,
    }));

    const response = await Effect.runPromise(getResourcesEffect());
    const body = await readJsonBody(response);

    expect(body.spawnGate).toMatchObject({
      state: 'blocked',
      reasons: [{
        domain: 'admission',
        severity: 'critical',
        code: 'memory_pressure',
      }],
      warnings: [{
        severity: 'critical',
        code: 'memory_pressure',
      }],
    });
  });

  it('returns explicit unavailable admission evidence when accepted health cannot be read', async () => {
    setSpawnGateHealthEvidenceReaderForTests(async () => {
      throw new Error('health evidence unavailable');
    });

    const response = await Effect.runPromise(getResourcesEffect());
    const body = await readJsonBody(response);

    expect(body.spawnGate).toEqual({
      state: 'unavailable',
      reason: 'Spawn gate health is unavailable.',
      reasons: [{
        code: 'admission.snapshot.unavailable',
        domain: 'admission',
        severity: 'critical',
        message: 'Spawn gate health is unavailable.',
      }],
      admittedWorkAgentCount: null,
      warnings: [],
      pressure: 0,
      stale: true,
    });
    // PAN-5843: cpu.load now reads the real node:os loadavg() (snapshot.ts
    // never overrides it), so it is left unasserted here as nondeterministic.
    expect(body.hostVitals).toMatchObject({
      cpu: { percent: null },
      mem: {
        usedBytes: null,
        availableBytes: null,
        swapUsedBytes: null,
        swapTotalBytes: null,
      },
    });
  });

  it('points acknowledgement-required spawn failures at the Machine Room resources view', () => {
    expect(spawnGuardrailResourcesHint('Acknowledge warnings before starting.')).toContain('/resources');
  });
});

async function readJsonBody(response: Awaited<ReturnType<typeof Effect.runPromise>>) {
  const raw = response.body as { body: Uint8Array } | null;
  const text = raw?.body ? new TextDecoder().decode(raw.body) : '{}';
  return JSON.parse(text) as Record<string, any>;
}

function decision(overrides: Partial<SpawnGuardrailDecision>): SpawnGuardrailDecision {
  return {
    blocked: false,
    requiresAcknowledgement: false,
    status: 200,
    warnings: [],
    health: {
      severity: 'normal',
      summary: {
        cpuPercent: 0,
        loadAverage1m: 0,
        loadPerCore1m: 0,
        availableMemoryBytes: 8 * GIB,
        totalMemoryBytes: 16 * GIB,
        usedMemoryBytes: 8 * GIB,
        memoryUsedPercent: 50,
        swapTotalBytes: 0,
        swapUsedBytes: 0,
        swapUsedPercent: 0,
        overcommitPercent: 0,
        agentCount: 1,
        workAgentCount: 1,
        planningAgentCount: 0,
        specialistSessionCount: 0,
        leakedSpecialistCount: 0,
        containerCount: 0,
        containerMemoryBytes: 0,
        overdeckMemoryBytes: 0,
        overdeckMemoryPercent: 0,
      },
      reasons: [],
      leakedSpecialists: [],
      freshness: {
        status: 'fresh',
        observedAt: '2026-07-17T04:00:00.000Z',
      },
    },
    ...overrides,
  };
}

function acceptedHealthFixture(
  overrides: Partial<AcceptedSystemHealthSnapshot> = {},
): AcceptedSystemHealthSnapshot {
  return {
    version: 2,
    state: 'healthy',
    updatedAt: '2026-07-17T04:00:00.000Z',
    nextPollMs: 15_000,
    host: {
      state: 'healthy',
      platform: 'linux',
      reasons: [],
      metrics: {
        cpuPercent: 12,
        loadAverage1m: 1.2,
        loadPerCore1m: 0.15,
        totalMemoryBytes: 16 * GIB,
        usedMemoryBytes: 8 * GIB,
        availableMemoryBytes: 8 * GIB,
        memoryUsedPercent: 50,
        memoryPressureSomeAvg10: 0,
        memoryPressureFullAvg10: 0,
        memoryPressureFreePercent: null,
        swapTotalBytes: 8 * GIB,
        swapUsedBytes: 0,
        swapUsedPercent: 0,
        swapActivityBytesPerMinute: 0,
        committedMemoryBytes: 8 * GIB,
        commitLimitBytes: 24 * GIB,
        virtualCommitmentPercent: 33.3,
      },
    },
    admission: {
      state: 'open',
      availableMemoryBytes: 8 * GIB,
      admittedWorkAgentCount: 1,
      reasons: [],
    },
    agents: [],
    services: [],
    topConsumers: [],
    summary: compatibilitySummary(),
    ...overrides,
  };
}

function compatibilityHealthFixture(): CompatibilitySystemHealthSnapshot {
  return {
    severity: 'normal',
    state: 'healthy',
    updatedAt: '2026-07-17T04:00:00.000Z',
    summary: compatibilitySummary(),
    admission: { admittedWorkAgentCount: 1, availableMemoryBytes: 8 * GIB },
    thresholds: {
      memoryAvailableWarningBytes: 4 * GIB,
      memoryAvailableCriticalBytes: 2 * GIB,
      swapUsedWarningPercent: 40,
      swapUsedCriticalPercent: 70,
      cpuLoadWarningPerCore: 2,
      cpuLoadCriticalPerCore: 4,
      overcommitWarningPercent: 80,
      overcommitCriticalPercent: 95,
    },
    reasons: [],
    structuredReasons: [],
    agents: [],
    leakedSpecialists: [],
    topConsumers: [],
    smeeRelay: {
      configured: false,
      running: false,
      status: 'not_configured',
      message: 'not configured',
    },
    deployStaleness: null,
    freshness: {
      status: 'fresh',
      observedAt: '2026-07-17T04:00:00.000Z',
    },
    transitionVersion: 1,
  };
}

function compatibilitySummary() {
  return {
    cpuPercent: 12,
    loadAverage1m: 1.2,
    loadPerCore1m: 0.15,
    availableMemoryBytes: 8 * GIB,
    totalMemoryBytes: 16 * GIB,
    usedMemoryBytes: 8 * GIB,
    memoryUsedPercent: 50,
    swapTotalBytes: 8 * GIB,
    swapUsedBytes: 0,
    swapUsedPercent: 0,
    committedMemoryBytes: 8 * GIB,
    commitLimitBytes: 24 * GIB,
    overcommitPercent: 33.3,
    agentCount: 1,
    workAgentCount: 1,
    planningAgentCount: 0,
    specialistSessionCount: 0,
    leakedSpecialistCount: 0,
    containerCount: 0,
    containerMemoryBytes: 0,
    overdeckMemoryBytes: 0,
    overdeckMemoryPercent: 0,
    smeeRelay: {
      configured: false,
      running: false,
      status: 'not_configured' as const,
      message: 'not configured',
    },
  };
}
