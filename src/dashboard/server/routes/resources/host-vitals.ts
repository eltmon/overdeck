import { statfs } from 'node:fs/promises';
import { loadavg } from 'node:os';

import { isPaneStateLive, type BackendPane, type SystemHealthSnapshot } from '@overdeck/contracts';

export interface HostVitalsContainer {
  id?: string;
  status?: string;
  labels?: Record<string, string>;
}

export interface HostVitalsAgent {
  id: string;
  state: BackendPane['state'];
}

export interface HostVitalsAgentFleet {
  burnUsdPerHour?: number;
  hypotheticalUsdPerHour?: number;
  totalUsd?: number;
}

export interface HostVitalsOptions {
  nowMs?: number;
  hostMetrics?: SystemHealthSnapshot['host']['metrics'];
  /** PAN-5843: all three load-average entries; defaults to node:os loadavg(). */
  loadAverage?: readonly number[];
  containers?: HostVitalsContainer[];
  dockerStale?: boolean;
  agents?: HostVitalsAgent[];
  agentFleet?: HostVitalsAgentFleet;
  disk?: {
    usedBytes: number;
    freeBytes: number;
    reclaimableBytes?: number;
  };
  networkCount?: number;
  networkPoolTotal?: number;
}

export interface HostVitalsSnapshot {
  stale: boolean;
  cpu: {
    percent: number | null;
    load: [number | null, number | null, number | null];
    spark: number[];
  };
  mem: {
    usedBytes: number | null;
    availableBytes: number | null;
    swapUsedBytes: number | null;
    swapTotalBytes: number | null;
  };
  disk: {
    usedBytes: number;
    freeBytes: number;
    reclaimableBytes: number;
  };
  docker: {
    containers: number;
    running: number;
    stacks: number;
    networks: number;
    networkPool: {
      used: number;
      total: number;
    };
    stale: boolean;
  };
  agents: {
    live: number;
    working: number;
    blocked: number;
    idle: number;
    finished: number;
    burnUsdPerHour: number;
    hypotheticalUsdPerHour: number;
    totalUsd: number;
  };
}

interface DockerCounts {
  containers: number;
  running: number;
  stacks: number;
  networks: number;
  networkPool: {
    used: number;
    total: number;
  };
}

const CPU_SPARK_MAX = 30;
let cpuSpark: number[] = [];
let cachedDockerCounts: DockerCounts = {
  containers: 0,
  running: 0,
  stacks: 0,
  networks: 0,
  networkPool: { used: 0, total: 31 },
};

export function resetHostVitalsForTests(): void {
  cpuSpark = [];
  cachedDockerCounts = {
    containers: 0,
    running: 0,
    stacks: 0,
    networks: 0,
    networkPool: { used: 0, total: 31 },
  };
}

/**
 * PAN-5839: used and free bytes of the filesystem holding `path` (the
 * Overdeck home, as the disk alert service reads). Free is what an
 * unprivileged writer can use, so used + free can be less than the size.
 */
export async function readHostDiskUsage(path: string): Promise<{ usedBytes: number; freeBytes: number }> {
  const stats = await statfs(path);
  return {
    usedBytes: (stats.blocks - stats.bfree) * stats.bsize,
    freeBytes: stats.bavail * stats.bsize,
  };
}

export function buildHostVitalsSnapshot(options: HostVitalsOptions = {}): HostVitalsSnapshot {
  const metrics = options.hostMetrics;
  const cpuPercent = metrics?.cpuPercent ?? null;
  if (cpuPercent !== null) {
    cpuSpark.push(cpuPercent);
    cpuSpark = cpuSpark.slice(-CPU_SPARK_MAX);
  }

  const dockerCounts = options.dockerStale
    ? cachedDockerCounts
    : computeDockerCounts(options.containers ?? [], options.networkCount ?? 0, options.networkPoolTotal ?? 31);
  if (!options.dockerStale) cachedDockerCounts = dockerCounts;

  const memory = {
    usedBytes: metrics?.usedMemoryBytes ?? null,
    availableBytes: metrics?.availableMemoryBytes ?? null,
    swapUsedBytes: metrics?.swapUsedBytes ?? null,
    swapTotalBytes: metrics?.swapTotalBytes ?? null,
  };
  const disk = options.disk ?? { usedBytes: 0, freeBytes: 0, reclaimableBytes: 0 };
  const agentCounts = computeAgentCounts(options.agents ?? [], options.agentFleet ?? {});

  return {
    stale: options.dockerStale === true,
    cpu: {
      percent: cpuPercent,
      load: formatLoadAverage(options.loadAverage ?? loadavg()),
      spark: [...cpuSpark],
    },
    mem: memory,
    disk: {
      usedBytes: disk.usedBytes,
      freeBytes: disk.freeBytes,
      reclaimableBytes: disk.reclaimableBytes ?? 0,
    },
    docker: {
      ...dockerCounts,
      stale: options.dockerStale === true,
    },
    agents: agentCounts,
  };
}

/** PAN-5843: all three load-average entries, each rounded to 2 decimals; a missing or non-finite entry is null, never a fabricated 0. */
function formatLoadAverage(loadAverage: readonly number[]): [number | null, number | null, number | null] {
  const format = (value: number | undefined): number | null =>
    typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
  return [format(loadAverage[0]), format(loadAverage[1]), format(loadAverage[2])];
}

function computeDockerCounts(
  containers: HostVitalsContainer[],
  networkCount: number,
  networkPoolTotal: number,
): DockerCounts {
  const stacks = new Set<string>();
  for (const container of containers) {
    const project = container.labels?.['com.docker.compose.project'];
    if (project) stacks.add(project);
  }

  return {
    containers: containers.length,
    running: containers.filter((container) => container.status === 'running').length,
    stacks: stacks.size,
    networks: networkCount,
    networkPool: {
      used: networkCount,
      total: networkPoolTotal,
    },
  };
}

/**
 * PAN-5843: counted straight off the pane's own backend state via
 * isPaneStateLive — no hasLiveTmuxSession literal, no lastActivity heuristic.
 * idle folds in `unknown` (not evidence of death, just no signal); finished
 * is Herdr's `done` (a finished turn, harness still at its prompt).
 */
function computeAgentCounts(
  agents: HostVitalsAgent[],
  fleet: HostVitalsAgentFleet,
): HostVitalsSnapshot['agents'] {
  const live = agents.filter((agent) => isPaneStateLive(agent.state));
  const countState = (state: BackendPane['state']) => live.filter((agent) => agent.state === state).length;

  return {
    live: live.length,
    working: countState('working'),
    blocked: countState('blocked'),
    idle: countState('idle') + countState('unknown'),
    finished: countState('done'),
    burnUsdPerHour: fleet.burnUsdPerHour ?? 0,
    hypotheticalUsdPerHour: fleet.hypotheticalUsdPerHour ?? 0,
    totalUsd: fleet.totalUsd ?? 0,
  };
}
