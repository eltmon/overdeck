import {
  projectLegacySystemHealthSummary,
  SystemHealthSnapshot as SystemHealthSnapshotSchema,
  type HealthReason,
  type SystemHealthSnapshot,
} from '@overdeck/contracts';
import { useQuery } from '@tanstack/react-query';
import { Effect, Schema } from 'effect';
import { usePageStatusPush } from '../lib/pageStatusPush';

const MEASURING_POLL_MS = 1_000;
const UNAVAILABLE_POLL_MS = 15_000;

function unavailableReason(
  message: string,
  domain: HealthReason['domain'],
): HealthReason {
  return {
    code: 'system.health_snapshot.unavailable',
    domain,
    severity: 'critical',
    message,
  };
}

export function unavailableSystemHealthSnapshot(
  message = 'The system health snapshot is unavailable.',
): SystemHealthSnapshot {
  const base: Omit<SystemHealthSnapshot, 'summary'> = {
    version: 2,
    state: 'unavailable',
    updatedAt: new Date().toISOString(),
    nextPollMs: UNAVAILABLE_POLL_MS,
    host: {
      state: 'unavailable',
      platform: 'unsupported',
      reasons: [unavailableReason(message, 'host')],
      metrics: {
        cpuPercent: null,
        loadAverage1m: null,
        loadPerCore1m: null,
        totalMemoryBytes: null,
        usedMemoryBytes: null,
        availableMemoryBytes: null,
        memoryUsedPercent: null,
        memoryPressureSomeAvg10: null,
        memoryPressureFullAvg10: null,
        memoryPressureFreePercent: null,
        swapTotalBytes: null,
        swapUsedBytes: null,
        swapUsedPercent: null,
        swapActivityBytesPerMinute: null,
        committedMemoryBytes: null,
        commitLimitBytes: null,
        virtualCommitmentPercent: null,
      },
    },
    admission: {
      state: 'unavailable',
      availableMemoryBytes: null,
      admittedWorkAgentCount: 0,
      reasons: [unavailableReason(message, 'admission')],
    },
    agents: [],
    services: [],
    topConsumers: [],
  };

  return {
    ...base,
    summary: projectLegacySystemHealthSummary(base),
  };
}

export async function fetchSystemHealth(): Promise<SystemHealthSnapshot> {
  try {
    const response = await fetch('/api/system/health');
    if (!response.ok) {
      const body = await response.text().catch(() => '');
      throw new Error(`Failed to fetch system health (${response.status}): ${body}`);
    }

    const payload: unknown = await response.json();
    return await Effect.runPromise(
      Schema.decodeUnknownEffect(SystemHealthSnapshotSchema)(payload),
    );
  } catch (error) {
    const message = error instanceof Error
      ? error.message
      : 'The system health snapshot is unavailable.';
    return unavailableSystemHealthSnapshot(message);
  }
}

/**
 * The server announces a new state or reason (PAN-7355), so a reader that shows only those does not poll.
 * `live`: the reader shows the host's numbers now, which no announcement carries.
 */
export function useSystemHealth({ live = false }: { live?: boolean } = {}) {
  const pushed = usePageStatusPush((state) => state.pushed.has('systemHealth'));
  return useQuery<SystemHealthSnapshot>({
    queryKey: ['system-health'],
    queryFn: fetchSystemHealth,
    refetchInterval: (query) => {
      const snapshot = query.state.data;
      if (!snapshot) return false;
      if (snapshot.state === 'measuring') return MEASURING_POLL_MS;
      // `unavailable` is also what this page makes of its own failed request, and the server knows nothing of that.
      return pushed && !live && snapshot.state !== 'unavailable' ? false : snapshot.nextPollMs;
    },
    refetchOnWindowFocus: live || !pushed,
  });
}
