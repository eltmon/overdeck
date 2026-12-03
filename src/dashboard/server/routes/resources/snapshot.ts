import { Effect } from 'effect';
import { isAgentPane } from '@overdeck/contracts';
import { HttpRouter } from 'effect/unstable/http';

import { getOverdeckHome } from '../../../../lib/paths.js';
import { getRunawaySnapshot } from '../../../../lib/cloister/runaway-process-patrol.js';
import { readComputeCostSnapshot } from '../../../../lib/costs/compute-cost.js';
import { getSupervisedConversationByTmuxSession } from '../../../../lib/overdeck/conversations.js';
import { getRuntimeCensusSnapshot } from '../../../../lib/runtime-census.js';
import { readCpuPsi } from '../../../../lib/system-health/cpu-psi.js';
import { getBackendPanes } from '../../services/backend-inventory.js';
import { getSharedIssueService } from '../../services/issue-service-singleton.js';
import { jsonResponse, jsonStringResponse } from '../../http-helpers.js';
import { httpHandler } from '../http-handler.js';
import { getAgentStatsSnapshotEffect } from './agents-stats.js';
import { getCoreServicesSnapshot } from './core-services.js';
import { getLatestDiskBreakdown, startDiskBreakdownCollector, stopDiskBreakdownCollector } from './disk-breakdown-service.js';
import { buildCapacityForecast } from './forecast.js';
import { buildHeldResources, markPaidOwnersLive, type HeldResources } from './held-by-issue.js';
import { getHostProcessesSnapshot } from './host-processes.js';
import { recordResourceHistorySample, startResourceHistory } from './history.js';
import { buildHostVitalsSnapshot, readHostDiskUsage, type HostVitalsSnapshot } from './host-vitals.js';
import { enrichContainersWithLimits } from './limits.js';
import {
  getPaidResourcesSnapshot,
  resetPaidResourcesForTests,
  startPaidResourcesCollector,
  stopPaidResourcesCollector,
} from './paid-resources.js';
import { buildReclaimPayload, listReclaimVenvIssueIds, loadClosedIssueIds } from './reclaim.js';
import { getCurrentDockerStats, getDockerStatsCollector, isDockerStatsCollectorStarted, isDockerStatsStale } from './shared.js';
import {
  getResourcesHealthEvidenceEffect,
  getSpawnGatePayloadEffect,
} from './spawn-gate.js';
import { buildResourceStacks, loadStackIssueStates } from './stacks.js';

export const RESOURCES_SNAPSHOT_INTERVAL_MS = 3_000;

let resourcesSnapshotJson: string | null = null;
/** PAN-5845 D2: the held object of the latest built snapshot — what the page shows. */
let latestHeld: HeldResources | null = null;
let resourcesSnapshotRefresh: Promise<void> | null = null;
let resourcesSnapshotTimer: ReturnType<typeof setInterval> | null = null;

/** PAN-5840 D13: issue id (uppercased) → title from the server's issue cache. */
function readIssueTitles(): Map<string, string> {
  const titles = new Map<string, string>();
  try {
    for (const issue of getSharedIssueService().getIssues({ cycle: 'all', includeCompleted: true })) {
      if (typeof issue?.identifier === 'string' && typeof issue.title === 'string') {
        titles.set(issue.identifier.toUpperCase(), issue.title);
      }
    }
  } catch {
    // No issue cache yet: rows show the issue id alone.
  }
  return titles;
}

/** PAN-5840: the conversation a pane with no issue belongs to, by its terminal session name. */
function readConversationForPane(agentId: string): { id: number; name: string; title: string | null } | null {
  try {
    const conversation = getSupervisedConversationByTmuxSession(agentId);
    return conversation ? { id: conversation.id, name: conversation.name, title: conversation.title } : null;
  } catch {
    return null;
  }
}

/** Build the resources payload from cached collectors and the live backend inventory. */
export function buildResourcesPayloadEffect() {
  return Effect.gen(function* () {
    const containers = enrichContainersWithLimits(getCurrentDockerStats());
    const agentStats = yield* getAgentStatsSnapshotEffect();
    const healthEvidence = yield* getResourcesHealthEvidenceEffect();
    const spawnGate = yield* getSpawnGatePayloadEffect(healthEvidence);
    const stoppedContainers: unknown[] = [];

    // PAN-3917 FR-12: the agent inventory is the terminal backend's, read
    // live. There is no agents table and no tmux cross-check — a pane in the
    // inventory is the agent, and its state is the backend's answer.
    // PAN-5842: a shell Overdeck never stamped (a restored pane) is not an agent.
    const allPanes = yield* Effect.promise(() => getBackendPanes());
    const panes = allPanes.filter((pane) => pane.state !== 'exited' && isAgentPane(pane));
    const agents = panes.map((pane) => ({
      id: pane.id,
      issueId: pane.issue,
      role: pane.role,
      harness: pane.harness,
      model: pane.model,
      state: pane.state,
      workspace: pane.workspace,
      terminalId: pane.terminalId,
      lastActivity: pane.stateSince === undefined ? undefined : new Date(pane.stateSince).toISOString(),
    }));
    const agentStatsById = new Map(agentStats.agents.map((agent) => [agent.id, agent]));
    // PAN-5839: a failed statfs leaves the disk unknown (zeros) for this tick.
    const disk = yield* Effect.promise(() => readHostDiskUsage(getOverdeckHome()).catch(() => undefined));
    const baseHostVitals = buildHostVitalsSnapshot({
      hostMetrics: healthEvidence.accepted?.host.metrics,
      containers,
      dockerStale: isDockerStatsStale(),
      disk,
      agents: agents.map((agent) => ({ id: agent.id, state: agent.state })),
      agentFleet: agentStats.hostVitals.agents,
    });
    // PAN-5843: the Deacon and dashboard core-service rows' CPU/memory come
    // from this same host census, not a hardcoded zero — read as a PEEK of
    // the last sample (never forcing a fresh one). getAgentStatsSnapshotEffect
    // already forces a real sample on its own schedule whenever agents exist;
    // forcing a second one here, every 3 s snapshot-refresh tick regardless
    // of agent presence, doubled the census's `ps` sampling rate on an idle
    // host and blew the bare-host-macos idle spawn budget. A null peek (no
    // sample taken yet) just leaves these two rows at 0, same as before.
    const census = getRuntimeCensusSnapshot();
    const stacks = buildResourceStacks(containers, yield* Effect.promise(() => loadStackIssueStates(containers)));
    // PAN-5840: the Fly read is the paid collector's 60 s cache, never a call on this path.
    const paidSnapshot = getPaidResourcesSnapshot();
    const titles = readIssueTitles();
    // PAN-5845 D20: Finished lists only sessions of merged or closed issues.
    const closedHeldIssueIds = yield* Effect.promise(() => loadClosedIssueIds(panes.flatMap((pane) => (pane.issue ? [pane.issue] : []))));
    const held = buildHeldResources({
      panes: allPanes,
      // A row with no process root measured nothing: its memory is "not measured", not 0.
      memoryByPaneId: new Map(agentStats.agents.filter((row) => row.rootPid !== null).map((row) => [row.id, row.memoryBytes])),
      stacks,
      paidMachines: paidSnapshot?.machines ?? [],
      remoteAgents: paidSnapshot?.remoteAgents ?? [],
      issueTitle: (issueId) => titles.get(issueId) ?? null,
      conversationFor: readConversationForPane,
      closedIssueIds: closedHeldIssueIds,
    });
    const paid = paidSnapshot ? { ...paidSnapshot, machines: markPaidOwnersLive(paidSnapshot.machines, held) } : null;
    // Only the venv candidates need a derived read: a stack already carries
    // its own state.
    const closedIssueIds = yield* Effect.promise(() => loadClosedIssueIds(listReclaimVenvIssueIds()));
    const reclaim = buildReclaimPayload(
      stacks,
      agents.map((agent) => ({ issueId: agent.issueId, hasLiveTmuxSession: true })),
      { closedIssueIds },
    );
    const hostVitals = {
      ...baseHostVitals,
      disk: {
        ...baseHostVitals.disk,
        reclaimableBytes: reclaim.reclaimTotals.diskBytes,
      },
    };

    return {
      agents: agents.map((agent) => ({
        ...agent,
        resourceStats: agentStatsById.get(agent.id) ?? null,
      })),
      coreServices: getCoreServicesSnapshot(census?.processesByPid),
      containers,
      diskBreakdown: getLatestDiskBreakdown(),
      forecast: buildCapacityForecast(stacks, { hostVitals }),
      held,
      hostVitals,
      hostProcesses: getHostProcessesSnapshot(getRunawaySnapshot()),
      stoppedContainers,
      networks: [],
      paid,
      reclaimCandidates: reclaim.reclaimCandidates,
      reclaimThresholdBytes: reclaim.reclaimThresholdBytes,
      reclaimTotals: reclaim.reclaimTotals,
      spawnGate,
      stacks,
      volumes: [],
      updatedAt: new Date().toISOString(),
    };
  });
}

/** Explicit fresh builder retained for focused tests and diagnostics. */
export function getResourcesEffect(): Effect.Effect<ReturnType<typeof jsonResponse>, never, never> {
  return buildResourcesPayloadEffect().pipe(Effect.map((payload) => jsonResponse(payload)));
}

export function refreshResourcesSnapshot(): Promise<void> {
  if (resourcesSnapshotRefresh) return resourcesSnapshotRefresh;
  resourcesSnapshotRefresh = Effect.runPromise(buildResourcesPayloadEffect())
    .then(async (payload) => {
      resourcesSnapshotJson = JSON.stringify(payload);
      latestHeld = payload.held;
      await recordHistorySample(payload.hostVitals);
    })
    .finally(() => {
      resourcesSnapshotRefresh = null;
    });
  return resourcesSnapshotRefresh;
}

/** PAN-5847 NFR-3: `readComputeCostSnapshot` reads files synchronously, so read it at most once a minute. */
const COMPUTE_COST_READ_INTERVAL_MS = 60_000;
let computeCostCache: { atMs: number; value: number | null } | null = null;

function readComputeUsdPerHourThrottled(now: number): number | null {
  if (computeCostCache && now - computeCostCache.atMs < COMPUTE_COST_READ_INTERVAL_MS) return computeCostCache.value;
  let value: number | null;
  try {
    value = readComputeCostSnapshot(now).totals.hourlyRunningUsd;
  } catch {
    value = null;
  }
  computeCostCache = { atMs: now, value };
  return value;
}

export function resetComputeCostCacheForTests(): void {
  computeCostCache = null;
}

/**
 * PAN-4311 FR-13, PAN-5847 FR-3: one history sample per snapshot refresh, so
 * `/api/resources/history/:range` has data. Skipped while CPU percent is
 * unknown. Any other unreadable metric is recorded as null, never 0.
 */
async function recordHistorySample(hostVitals: HostVitalsSnapshot): Promise<void> {
  const cpuPercent = hostVitals.cpu.percent;
  if (cpuPercent == null) return;
  const { usedBytes, availableBytes, swapUsedBytes, swapTotalBytes } = hostVitals.mem;
  // used = MemTotal - MemAvailable, so used + available is MemTotal.
  const totalBytes = (usedBytes ?? 0) + (availableBytes ?? 0);
  const psi = await readCpuPsi();
  const disk = hostVitals.disk;
  // df's Use%: used / (used + available).
  const diskSeen = disk.usedBytes + disk.freeBytes;
  const computeUsd = readComputeUsdPerHourThrottled(Date.now());
  recordResourceHistorySample({
    cpuPercent,
    memoryPercent: usedBytes != null && totalBytes > 0 ? (usedBytes / totalBytes) * 100 : null,
    swapPercent: swapUsedBytes != null && swapTotalBytes ? (swapUsedBytes / swapTotalBytes) * 100 : null,
    diskPercent: diskSeen > 0 ? (disk.usedBytes / diskSeen) * 100 : null,
    runningAgents: hostVitals.agents.live,
    dockerContainers: isDockerStatsCollectorStarted() && !hostVitals.docker.stale ? hostVitals.docker.running : null,
    psiCpuSomeAvg10: psi.someAvg10,
    psiCpuSomeAvg60: psi.someAvg60,
    costUsdPerHour: computeUsd === null
      ? null
      : Math.round((hostVitals.agents.burnUsdPerHour + computeUsd) * 100) / 100,
  });
}

/** PAN-5845 D2: the resource action door resolves targets only from this. */
export function getLatestHeldResources(): HeldResources | null {
  return latestHeld;
}

export function getResourcesSnapshotEffect(): Effect.Effect<ReturnType<typeof jsonResponse>, never, never> {
  return Effect.sync(() => resourcesSnapshotJson
    ? jsonStringResponse(resourcesSnapshotJson)
    : jsonResponse({ error: 'Resources snapshot is warming' }, 503));
}

/**
 * `measureDisk` starts the disk breakdown collector (PAN-5846). Only the primary
 * dashboard measures disk (D14); a peer's payload carries `diskBreakdown: null`.
 */
export function startResourcesSnapshotService(options: { measureDisk?: boolean } = {}): () => void {
  if (resourcesSnapshotTimer) return stopResourcesSnapshotService;
  startPaidResourcesCollector();
  // PAN-5839: the snapshot reads the Docker collector's cache, which stays
  // empty until something starts the collector. Start it here so the page
  // never depends on another module having started it first.
  getDockerStatsCollector();
  if (options.measureDisk) startDiskBreakdownCollector();
  void startResourceHistory().catch((error: unknown) => {
    console.warn('[resources-history] start failed:', error instanceof Error ? error.message : error);
  });
  void refreshResourcesSnapshot().catch((error) => {
    console.warn('[resources-snapshot] initial refresh failed:', error instanceof Error ? error.message : error);
  });
  resourcesSnapshotTimer = setInterval(() => {
    void refreshResourcesSnapshot().catch((error) => {
      console.warn('[resources-snapshot] refresh failed; keeping last-good snapshot:', error instanceof Error ? error.message : error);
    });
  }, RESOURCES_SNAPSHOT_INTERVAL_MS);
  resourcesSnapshotTimer.unref?.();
  return stopResourcesSnapshotService;
}

export function stopResourcesSnapshotService(): void {
  if (resourcesSnapshotTimer) clearInterval(resourcesSnapshotTimer);
  resourcesSnapshotTimer = null;
  stopPaidResourcesCollector();
  stopDiskBreakdownCollector();
}

export function resetResourcesSnapshotForTests(): void {
  stopResourcesSnapshotService();
  resourcesSnapshotJson = null;
  latestHeld = null;
  resourcesSnapshotRefresh = null;
  resetPaidResourcesForTests();
  resetComputeCostCacheForTests();
}

export const getResourcesRoute = HttpRouter.add(
  'GET',
  '/api/resources',
  httpHandler(getResourcesSnapshotEffect()),
);
