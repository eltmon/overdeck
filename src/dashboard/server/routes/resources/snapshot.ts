import { Effect } from 'effect';
import { isAgentPane, paneAgentKey } from '@overdeck/contracts';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { getOverdeckHome } from '../../../../lib/paths.js';
import { getRunawaySnapshot } from '../../../../lib/cloister/runaway-process-patrol.js';
import { readComputeCostSnapshot } from '../../../../lib/costs/compute-cost.js';
import { getSupervisedConversationByTmuxSession } from '../../../../lib/overdeck/conversations.js';
import { getRuntimeCensusSnapshot } from '../../../../lib/runtime-census.js';
import { readCpuPsi } from '../../../../lib/system-health/cpu-psi.js';
import { getBackendPanes } from '../../services/backend-inventory.js';
import { getAgentCostStatsSnapshot } from '../../services/dashboard-poll-snapshots.js';
import { getSharedIssueService } from '../../services/issue-service-singleton.js';
import { setHostSampleObserver } from '../../services/system-health-service.js';
import { jsonResponse, jsonStringResponse } from '../../http-helpers.js';
import { httpHandler } from '../http-handler.js';
import { getAgentStatsSnapshotEffect, minimalAgentFromPane, type AgentStatsSnapshot } from './agents-stats.js';
import { getCoreServicesSnapshot } from './core-services.js';
import {
  DISK_BREAKDOWN_VIEWER_TTL_MS,
  getLatestDiskBreakdown,
  notifyDiskBreakdownViewerActive,
  startDiskBreakdownCollector,
  stopDiskBreakdownCollector,
} from './disk-breakdown-service.js';
import { buildCapacityForecast } from './forecast.js';
import { buildHeldResources, markPaidOwnersLive, type HeldResources } from './held-by-issue.js';
import { getHostProcessesSnapshot } from './host-processes.js';
import { recordHostMemorySample, recordResourceHistorySample, startResourceHistory } from './history.js';
import { buildHostVitalsSnapshot, readHostDiskUsage, type HostVitalsAgentFleet, type HostVitalsSnapshot } from './host-vitals.js';
import { enrichContainersWithLimits } from './limits.js';
import {
  getPaidResourcesSnapshot,
  resetPaidResourcesForTests,
  startPaidResourcesCollector,
  stopPaidResourcesCollector,
} from './paid-resources.js';
import { buildReclaimPayload, listReclaimVenvIssueIds, loadClosedIssueIds } from './reclaim.js';
import { getCurrentDockerStats, getDockerStatsCollector, isDockerStatsKnown, isDockerStatsStale } from './shared.js';
import {
  getResourcesHealthEvidenceEffect,
  getSpawnGatePayloadEffect,
} from './spawn-gate.js';
import { buildResourceStacks, loadStackIssueStates } from './stacks.js';
import {
  isResourcesViewerActive,
  markResourcesViewerActive,
  resetResourcesViewerActivityForTests,
} from './viewer-activity.js';

export const RESOURCES_SNAPSHOT_INTERVAL_MS = 3_000;
/** PAN-6438 D2: idle light-tick cadence; fills every 1-minute history slot. */
export const RESOURCES_IDLE_INTERVAL_MS = 30_000;
/** PAN-6438 D3: a viewer keeps the 3 s cadence this long; 3× ResourcesPanel's 30 s poll. */
export const RESOURCES_VIEWER_TTL_MS = 90_000;

let resourcesSnapshotJson: string | null = null;
/** PAN-5845 D2: the held object of the latest built snapshot — what the page shows. */
let latestHeld: HeldResources | null = null;
let resourcesSnapshotRefresh: Promise<void> | null = null;
let resourcesSnapshotTimer: ReturnType<typeof setTimeout> | null = null;
let resourcesServiceRunning = false;
/** Bumped on every start, stop and reset, so a tick from an earlier run never schedules the next one. */
let resourcesServiceGeneration = 0;
/** The delay of the pending timer; null while a tick runs or the service is stopped. */
let scheduledDelayMs: number | null = null;
/** The tick in flight (startup or timer), so tests can wait for it. */
let resourcesTickInFlight: Promise<void> | null = null;
/** When the last full build finished (ms epoch); null before the first. */
let lastSnapshotBuiltAtMs: number | null = null;

function readContainers() {
  return enrichContainersWithLimits(getCurrentDockerStats());
}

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

/** PAN-7055: how long an idle tick waits for one read that has no bound of its own. */
export const RESOURCES_READ_DEADLINE_MS = 10_000;

/** `read`, or null when it fails or has not settled in time, so a hung read cannot stop the sampling. */
async function readWithinDeadline<T>(read: Promise<T>): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>((done) => { timer = setTimeout(() => done(null), RESOURCES_READ_DEADLINE_MS); });
  try {
    return await Promise.race([read.catch(() => null), deadline]);
  } finally {
    clearTimeout(timer);
  }
}

let diskReadInFlight: ReturnType<typeof readHostDiskUsage> | null = null;

/** One `statfs` at a time: a hung one holds a file-system thread, and a second would hold another. */
function readHostDiskOnce(): ReturnType<typeof readHostDiskUsage> {
  diskReadInFlight ??= readHostDiskUsage(getOverdeckHome()).finally(() => { diskReadInFlight = null; });
  return diskReadInFlight;
}

/** PAN-6438 / PAN-6484: the inputs both the full build and the idle light tick need. */
function buildHostVitalsInputsEffect(options: { includeAgentStats: boolean }) {
  return Effect.gen(function* () {
    const containers = readContainers();
    const healthEvidence = yield* getResourcesHealthEvidenceEffect();

    // PAN-3917 FR-12: the agent inventory is the terminal backend's, read
    // live. PAN-5842: a shell Overdeck never stamped is not an agent.
    // PAN-6484: read once per tick and shared with the agent stats below.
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
    let agentStats: AgentStatsSnapshot | null = null;
    let fleetCostKnown = true;
    let agentFleet: HostVitalsAgentFleet = { burnUsdPerHour: 0, hypotheticalUsdPerHour: 0, totalUsd: 0 };
    if (options.includeAgentStats) {
      const minimalAgents = panes.map(minimalAgentFromPane);
      agentStats = yield* getAgentStatsSnapshotEffect({ listAgents: async () => minimalAgents });
      agentFleet = agentStats.hostVitals.agents;
    } else if (panes.length > 0) {
      // PAN-6484 D2: an idle tick runs no ps census, Herdr shell-pid probe or
      // idle-age read; it reads only the fleet cost the history sample needs.
      const costStats = yield* Effect.promise(() => readWithinDeadline(getAgentCostStatsSnapshot(panes.map(paneAgentKey))));
      fleetCostKnown = costStats !== null;
      agentFleet = sumFleetCosts((costStats ?? []).map(([, stat]) => stat));
    }
    // PAN-5839: a failed statfs leaves the disk unknown (zeros) for this tick.
    const disk = (yield* Effect.promise(() => readWithinDeadline(readHostDiskOnce()))) ?? undefined;
    const baseHostVitals = buildHostVitalsSnapshot({
      hostMetrics: healthEvidence.accepted?.host.metrics,
      containers,
      dockerStale: isDockerStatsStale(),
      disk,
      agents: agents.map((agent) => ({ id: agent.id, state: agent.state })),
      agentFleet,
    });
    return { containers, agentStats, healthEvidence, allPanes, panes, agents, baseHostVitals, fleetCostKnown };
  });
}

function roundCents(value: number): number {
  return Math.round(value * 100) / 100;
}

function sumFleetCosts(stats: ReadonlyArray<{ burnUsdPerHour: number; hypotheticalUsdPerHour: number; totalUsd: number }>): HostVitalsAgentFleet {
  return {
    burnUsdPerHour: roundCents(stats.reduce((sum, stat) => sum + stat.burnUsdPerHour, 0)),
    hypotheticalUsdPerHour: roundCents(stats.reduce((sum, stat) => sum + stat.hypotheticalUsdPerHour, 0)),
    totalUsd: roundCents(stats.reduce((sum, stat) => sum + stat.totalUsd, 0)),
  };
}

/** Build the resources payload from cached collectors and the live backend inventory. */
export function buildResourcesPayloadEffect() {
  return Effect.gen(function* () {
    const { containers, agentStats, healthEvidence, allPanes, panes, agents, baseHostVitals } = yield* buildHostVitalsInputsEffect({ includeAgentStats: true });
    const agentRows = agentStats?.agents ?? [];
    const spawnGate = yield* getSpawnGatePayloadEffect(healthEvidence);
    const stoppedContainers: unknown[] = [];
    const agentStatsById = new Map(agentRows.map((agent) => [agent.id, agent]));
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
    // PAN-5845 D20 + reclaim venvs: one closed-issue read per build (PAN-6438).
    // Finished lists only sessions of merged or closed issues; extra ids are
    // harmless to both consumers.
    const closedIssueIds = yield* Effect.promise(() => loadClosedIssueIds([
      ...panes.flatMap((pane) => (pane.issue ? [pane.issue] : [])),
      ...listReclaimVenvIssueIds(),
    ]));
    const held = buildHeldResources({
      panes: allPanes,
      // A row with no process root measured nothing: its memory is "not measured", not 0.
      memoryByPaneId: new Map(agentRows.filter((row) => row.rootPid !== null).map((row) => [row.id, row.memoryBytes])),
      stacks,
      paidMachines: paidSnapshot?.machines ?? [],
      remoteAgents: paidSnapshot?.remoteAgents ?? [],
      issueTitle: (issueId) => titles.get(issueId) ?? null,
      conversationFor: readConversationForPane,
      closedIssueIds,
    });
    const paid = paidSnapshot ? { ...paidSnapshot, machines: markPaidOwnersLive(paidSnapshot.machines, held) } : null;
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
      lastSnapshotBuiltAtMs = Date.now();
      await recordHistorySample(payload.hostVitals);
    })
    .finally(() => {
      resourcesSnapshotRefresh = null;
    });
  return resourcesSnapshotRefresh;
}

/** PAN-6438 D1: idle mode — one history sample, no full build, no serialization. */
export function recordIdleResourcesSample(): Promise<void> {
  return Effect.runPromise(buildHostVitalsInputsEffect({ includeAgentStats: false }))
    .then(({ baseHostVitals, fleetCostKnown }) => {
      // Fact 18: keep the host-process burst retention fed while nobody looks (pure, no I/O).
      getHostProcessesSnapshot(getRunawaySnapshot());
      return recordHistorySample(baseHostVitals, fleetCostKnown);
    });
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
 * unknown. Any other unreadable metric is recorded as null, never 0. Memory and
 * swap are not in it: `recordHostMemorySample` takes them from each host health
 * reading, because the reads before this one stall on a paging host (PAN-7055).
 */
async function recordHistorySample(hostVitals: HostVitalsSnapshot, fleetCostKnown = true): Promise<void> {
  const cpuPercent = hostVitals.cpu.percent;
  if (cpuPercent == null) return;
  const psi = await readCpuPsi();
  const disk = hostVitals.disk;
  // df's Use%: used / (used + available).
  const diskSeen = disk.usedBytes + disk.freeBytes;
  const computeUsd = readComputeUsdPerHourThrottled(Date.now());
  recordResourceHistorySample({
    cpuPercent,
    diskPercent: diskSeen > 0 ? (disk.usedBytes / diskSeen) * 100 : null,
    runningAgents: hostVitals.agents.live,
    dockerContainers: isDockerStatsKnown() && !hostVitals.docker.stale ? hostVitals.docker.running : null,
    psiCpuSomeAvg10: psi.someAvg10,
    psiCpuSomeAvg60: psi.someAvg60,
    costUsdPerHour: computeUsd === null || !fleetCostKnown
      ? null
      : Math.round((hostVitals.agents.burnUsdPerHour + computeUsd) * 100) / 100,
  });
}

/** PAN-5845 D2: the resource action door resolves targets only from this. */
export function getLatestHeldResources(): HeldResources | null {
  return latestHeld;
}

/** PAN-6438 D5: a snapshot older than this was built while idle; refresh before serving it. */
export const RESOURCES_STALE_AFTER_MS = 15_000;

/**
 * PAN-6438 FR-3: mark a viewer; await one full build when the cached snapshot
 * is stale. Resolves true when the snapshot is fresh (cached or just rebuilt),
 * false when the refresh failed and only an older snapshot (or none) remains.
 */
export async function ensureFreshResourcesSnapshot(nowMs = Date.now()): Promise<boolean> {
  noteResourcesViewer(nowMs);
  const fresh = lastSnapshotBuiltAtMs !== null && nowMs - lastSnapshotBuiltAtMs < RESOURCES_STALE_AFTER_MS;
  if (fresh) return true;
  try {
    await refreshResourcesSnapshot(); // shared with any build in flight
    return true;
  } catch (error) {
    console.warn('[resources-snapshot] viewer refresh failed; serving last-good snapshot:', error instanceof Error ? error.message : error);
    return false;
  }
}

export function getResourcesSnapshotEffect(): Effect.Effect<ReturnType<typeof jsonResponse>, never, never> {
  return Effect.promise(() => ensureFreshResourcesSnapshot()).pipe(
    Effect.map(() => (resourcesSnapshotJson
      ? jsonStringResponse(resourcesSnapshotJson)
      : jsonResponse({ error: 'Resources snapshot is warming' }, 503))),
  );
}

/**
 * PAN-7176: `?view=containers` answers `{ containers }` from the Docker
 * collector's cache. The issue list needs nothing else, so it is no viewer: it
 * neither builds the snapshot nor keeps the 3 s cadence going.
 */
export function getResourcesResponseEffect(view: string | null): ReturnType<typeof getResourcesSnapshotEffect> {
  if (view === 'containers') {
    return Effect.sync(() => jsonResponse({ containers: readContainers() }));
  }
  return getResourcesSnapshotEffect();
}

function resourcesViewerActive(nowMs = Date.now()): boolean {
  return isResourcesViewerActive(RESOURCES_VIEWER_TTL_MS, nowMs);
}

/** PAN-6438 FR-2: 3 s while a viewer is active, 30 s light ticks otherwise. */
function scheduleResourcesTick(): void {
  if (!resourcesServiceRunning) return;
  if (resourcesSnapshotTimer) clearTimeout(resourcesSnapshotTimer);
  const delayMs = resourcesViewerActive() ? RESOURCES_SNAPSHOT_INTERVAL_MS : RESOURCES_IDLE_INTERVAL_MS;
  scheduledDelayMs = delayMs;
  resourcesSnapshotTimer = setTimeout(() => {
    resourcesSnapshotTimer = null;
    scheduledDelayMs = null;
    startResourcesTick();
  }, delayMs);
  resourcesSnapshotTimer.unref?.();
}

/** Run one tick, then schedule the next one when it settles. */
function startResourcesTick(): void {
  const generation = resourcesServiceGeneration;
  const tick: Promise<void> = runResourcesTick().finally(() => {
    // A tick that outlived a stop/start or reset belongs to an earlier run: it neither clears nor schedules.
    if (generation !== resourcesServiceGeneration) return;
    if (resourcesTickInFlight === tick) resourcesTickInFlight = null;
    scheduleResourcesTick();
  });
  resourcesTickInFlight = tick;
}

async function runResourcesTick(): Promise<void> {
  try {
    if (resourcesViewerActive()) await refreshResourcesSnapshot();
    else await recordIdleResourcesSample();
  } catch (error) {
    console.warn('[resources-snapshot] tick failed; keeping last-good snapshot:', error instanceof Error ? error.message : error);
  }
}

/** PAN-6438: a viewer arrived — move an idle 30 s timer onto the 3 s cadence now. */
function onResourcesViewer(): void {
  if (resourcesServiceRunning && scheduledDelayMs !== null && scheduledDelayMs !== RESOURCES_SNAPSHOT_INTERVAL_MS) {
    scheduleResourcesTick();
  }
}

/** PAN-6438: record a viewer, move the loop to the active cadence, and wake an idle disk collector. */
export function noteResourcesViewer(nowMs = Date.now()): void {
  const diskWasIdle = !isResourcesViewerActive(DISK_BREAKDOWN_VIEWER_TTL_MS, nowMs);
  markResourcesViewerActive(nowMs);
  onResourcesViewer();
  if (diskWasIdle) notifyDiskBreakdownViewerActive();
}

/** Resolves when the tick in flight (startup or timer) has settled. Tests only. */
export async function settleResourcesSnapshotForTests(): Promise<void> {
  while (resourcesTickInFlight) await resourcesTickInFlight;
}

/**
 * `measureDisk` starts the disk breakdown collector (PAN-5846). Only the primary
 * dashboard measures disk (D14); a peer's payload carries `diskBreakdown: null`.
 */
export function startResourcesSnapshotService(options: { measureDisk?: boolean } = {}): () => void {
  if (resourcesServiceRunning) return stopResourcesSnapshotService;
  resourcesServiceRunning = true;
  resourcesServiceGeneration += 1;
  startPaidResourcesCollector();
  // PAN-5839: the snapshot reads the Docker collector's cache, which stays
  // empty until something starts the collector. Start it here so the page
  // never depends on another module having started it first.
  getDockerStatsCollector();
  if (options.measureDisk) startDiskBreakdownCollector();
  void startResourceHistory().catch((error: unknown) => {
    console.warn('[resources-history] start failed:', error instanceof Error ? error.message : error);
  });
  setHostSampleObserver(recordHostMemorySample);
  // PAN-6438 D4: the first tick is a light tick unless a viewer is already active.
  startResourcesTick();
  return stopResourcesSnapshotService;
}

export function stopResourcesSnapshotService(): void {
  resourcesServiceRunning = false;
  resourcesServiceGeneration += 1;
  // A tick still running belongs to this ended run; it no longer counts as in flight.
  resourcesTickInFlight = null;
  if (resourcesSnapshotTimer) clearTimeout(resourcesSnapshotTimer);
  resourcesSnapshotTimer = null;
  scheduledDelayMs = null;
  setHostSampleObserver(null);
  stopPaidResourcesCollector();
  stopDiskBreakdownCollector();
}

export function resetResourcesSnapshotForTests(): void {
  stopResourcesSnapshotService();
  resourcesSnapshotJson = null;
  latestHeld = null;
  resourcesSnapshotRefresh = null;
  resourcesTickInFlight = null;
  lastSnapshotBuiltAtMs = null;
  diskReadInFlight = null;
  resetResourcesViewerActivityForTests();
  resetPaidResourcesForTests();
  resetComputeCostCacheForTests();
}

export const getResourcesRoute = HttpRouter.add(
  'GET',
  '/api/resources',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    return yield* getResourcesResponseEffect(new URL(request.url, 'http://localhost').searchParams.get('view'));
  })),
);
