import { readFile } from 'node:fs/promises';
import { cpus, loadavg, platform } from 'node:os';
import { performance } from 'node:perf_hooks';

import {
  projectLegacySystemHealthSummary,
  type AgentHealthSnapshot,
  type HealthReason,
  type HealthState,
  type SpecialistLifecycle,
  type SystemHealthSnapshot as SharedSystemHealthSnapshot,
} from '@overdeck/contracts';

import { isAgentPane, type BackendPane } from '@overdeck/contracts';
import { getBackendPanes } from './backend-inventory.js';
import { loadIssueStatesForIssues } from './derived-issue-state.js';
import { classifyAgentHealth } from '../../../lib/agents/health.js';
import { resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { isSmeeConfigured, isSmeeProcessRunning } from '../../../lib/smee.js';
import { descendantPidsForSession, getRuntimeCensus } from '../../../lib/runtime-census.js';
import type { ContainerStats } from '../../../lib/docker-stats.js';
// PAN-5839: one Docker collector process-wide, shared with the Resources page.
import { getDockerStatsCollector } from '../routes/resources/shared.js';
import { getBuildInfo } from '../../../lib/deploy/build-info.js';
import {
  SYSTEM_HEALTH_DEFAULTS,
  resolveSystemHealthConfig,
  type EffectiveSystemHealthConfig,
  type SystemHealthThresholds,
} from '../../../lib/system-health/config.js';
import { createHostHealthCollector } from '../../../lib/system-health/collector.js';
import { evaluateHostPressure } from '../../../lib/system-health/evaluate.js';
import {
  parseMemoryPsi,
  readProcMemory,
  type ProcMemorySnapshot,
} from './proc-memory.js';

// PAN-4267: readProcMemory/parseMemoryPsi/ProcMemorySnapshot moved to
// proc-memory.ts to keep this file under the god-file line cap; re-exported
// here since memory-governor.ts and tests import them from this module.
export { parseMemoryPsi, readProcMemory, type ProcMemorySnapshot };
import {
  createSystemHealthSampler,
  type AssessmentFreshness,
  type RawHealthAssessment,
  type SystemHealthSampler,
} from '../../../lib/system-health/sampler.js';
import type { HostMetricSample } from '../../../lib/system-health/types.js';

/**
 * PAN-3917 D1: the deploy patrol and its staleness computation are deleted.
 * The field survives on the health payload as `null` so the UI stops claiming
 * the running build is stale when nothing measures it any more.
 */
export interface BuildStaleness {
  readonly stale: boolean;
  readonly behindBy: number;
  readonly buildCommit: string | null;
  readonly headCommit: string | null;
}
import { initEventStore } from '../event-store.js';
import { getDashboardIdentity } from '../identity.js';
import {
  acceptedReasons,
  hostMetrics,
  overallHealthState,
  runtimeHealthState,
  serviceHealth,
  stateToLegacySeverity,
  type SystemHealthSeverity,
} from './system-health-v2.js';

const GIB = 1024 ** 3;

interface CpuSample {
  idle: number;
  total: number;
}

export interface HealthAgentProcess {
  id: string;
  issueId: string;
  role?: string;
  kind: 'work' | 'planning' | 'specialist' | 'other';
  /** The terminal backend's agent state (FR-12), not a persisted mirror. */
  status: BackendPane['state'];
  lifecycle: SpecialistLifecycle;
  tmuxActive: boolean;
  memoryBytes: number;
  memoryGb: number;
  currentIssue?: string;
}

export interface AgentAdmissionCandidate {
  role?: string;
  status: BackendPane['state'];
  startedAt?: string;
  tmuxActive: boolean;
}

export interface HealthLeakedSpecialist {
  name: string;
  currentIssue: string;
  reason: string;
}

export interface HealthConsumer {
  id: string;
  label: string;
  type: 'agent' | 'specialist' | 'container';
  memoryBytes: number;
  memoryGb: number;
  cpuPercent?: number;
  issueId?: string;
  currentIssue?: string;
  leaked?: boolean;
  killTarget?: {
    kind: 'agent' | 'specialist' | 'container';
    agentId?: string;
    containerId?: string;
    projectKey?: string;
    issueId?: string;
    specialistType?: string;
  };
}

export interface SmeeRelayHealth {
  configured: boolean;
  running: boolean;
  status: 'not_configured' | 'running' | 'stopped' | 'unknown';
  message: string;
}

interface CollectedSystemHealthSnapshot {
  severity: SystemHealthSeverity;
  updatedAt: string;
  admission: {
    admittedWorkAgentCount: number;
  };
  summary: {
    cpuPercent: number;
    loadAverage1m: number;
    loadPerCore1m: number;
    totalMemoryBytes: number;
    usedMemoryBytes: number;
    availableMemoryBytes: number;
    memoryUsedPercent: number;
    swapTotalBytes: number;
    swapUsedBytes: number;
    swapUsedPercent: number;
    committedMemoryBytes: number;
    commitLimitBytes: number;
    overcommitPercent: number;
    agentCount: number;
    workAgentCount: number;
    planningAgentCount: number;
    specialistSessionCount: number;
    leakedSpecialistCount: number;
    containerCount: number;
    containerMemoryBytes: number;
    overdeckMemoryBytes: number;
    overdeckMemoryPercent: number;
  };
  thresholds: SystemHealthThresholds;
  reasons: string[];
  agents: HealthAgentProcess[];
  leakedSpecialists: HealthLeakedSpecialist[];
  topConsumers: HealthConsumer[];
  smeeRelay: SmeeRelayHealth;
  deployStaleness: BuildStaleness | null;
}

export interface SystemHealthSnapshot extends CollectedSystemHealthSnapshot {
  state: HealthState;
  structuredReasons: HealthReason[];
  freshness: AssessmentFreshness;
  transitionVersion: number;
}

interface CollectedSystemHealthBundle {
  accepted: SharedSystemHealthSnapshot;
  compatibility: CollectedSystemHealthSnapshot;
}

export interface SystemHealthEvidenceSnapshot {
  accepted: SharedSystemHealthSnapshot;
  compatibility: SystemHealthSnapshot;
}

let previousCpuSample: CpuSample | null = null;
let previousCpuSampleAt = 0;
const hostHealthCollector = createHostHealthCollector();
let previousHostMetricSample: HostMetricSample | undefined;
let systemHealthSampler: SystemHealthSampler<CollectedSystemHealthBundle> | null = null;
let eventStorePromise: ReturnType<typeof initEventStore> | null = null;
let cachedSystemHealthConfig: EffectiveSystemHealthConfig | null = null;
let resourceConfigLoadedAt = 0;
let resourceConfigInflight: Promise<void> | null = null;

export async function getDeployStaleness(): Promise<BuildStaleness | null> {
  return null;
}

function bytesToGb(bytes: number): number {
  return Math.round((bytes / GIB) * 100) / 100;
}

function toPercent(part: number, total: number): number {
  if (total <= 0) return 0;
  return Math.round((part / total) * 1000) / 10;
}

const AGENT_STARTUP_GRACE_MS = 5 * 60 * 1000;

export function countAdmittedWorkAgents(
  agents: readonly AgentAdmissionCandidate[],
  nowMs = Date.now(),
): number {
  return agents.filter((agent) => {
    if (agent.role !== 'work') return false;
    // `unknown` is a pane whose agent has not reported yet — the state the old
    // mirror called `starting`.
    if (agent.status === 'exited' || agent.status === 'done') return false;
    if (agent.tmuxActive) return true;
    if (agent.status !== 'unknown' || !agent.startedAt) return false;

    const startedAtMs = Date.parse(agent.startedAt);
    const ageMs = nowMs - startedAtMs;
    return Number.isFinite(startedAtMs)
      && ageMs >= 0
      && ageMs < AGENT_STARTUP_GRACE_MS;
  }).length;
}

export function classifyAgentKind(
  agentId: string,
  role?: string,
): HealthAgentProcess['kind'] {
  // Legacy prefixes (older agents may still exist on disk)
  if (agentId.startsWith('planning-')) return 'planning';
  if (agentId.startsWith('specialist-')) return 'specialist';
  // Modern naming — every agent starts with `agent-`. Disambiguate by role:
  // role='work' (or unset for legacy state files) → work agent or swarm slot
  // role='review'/'review-*'/'test'/'ship' → specialist
  // PAN-1257: without this, every specialist gets misclassified as work and
  // inflates workAgentCount, hitting agentBlockCount cap and blocking swarms.
  if (agentId.startsWith('agent-')) {
    if (role === 'work' || role === undefined) return 'work';
    return 'specialist';
  }
  if (agentId.endsWith('-agent')) return 'specialist';
  return 'other';
}

export async function readGlobalResourceConfig(): Promise<void> {
  cachedSystemHealthConfig = resolveSystemHealthConfig();
  resourceConfigLoadedAt = Date.now();
}

async function ensureResourceConfigLoaded(): Promise<void> {
  const pollSeconds = cachedSystemHealthConfig?.pollSeconds ?? SYSTEM_HEALTH_DEFAULTS.pollSeconds;
  const ttl = Math.max(5_000, pollSeconds * 1000);
  if (resourceConfigLoadedAt > 0 && Date.now() - resourceConfigLoadedAt < ttl) return;
  if (!resourceConfigInflight) {
    resourceConfigInflight = readGlobalResourceConfig().finally(() => {
      resourceConfigInflight = null;
    });
  }
  await resourceConfigInflight;
}

export function getResourceConfig() {
  cachedSystemHealthConfig ??= resolveSystemHealthConfig();
  return cachedSystemHealthConfig.resources;
}

function getHealthPollTtlMs(): number {
  return Math.max(
    1,
    cachedSystemHealthConfig?.pollSeconds ?? SYSTEM_HEALTH_DEFAULTS.pollSeconds,
  ) * 1000;
}

async function readLoadAverage(): Promise<number> {
  if (platform() === 'darwin') {
    const load = loadavg()[0] ?? 0;
    return Number.isFinite(load) ? load : 0;
  }
  const content = await readFile('/proc/loadavg', 'utf-8');
  const load = Number((content.trim().split(/\s+/)[0] ?? '0').trim());
  return Number.isFinite(load) ? load : 0;
}

async function readCpuPercent(): Promise<number> {
  if (platform() === 'darwin') {
    const coreCount = Math.max(cpus().length, 1);
    const load = loadavg()[0] ?? 0;
    return Math.round(Math.min(load / coreCount, 1) * 1000) / 10;
  }

  const content = await readFile('/proc/stat', 'utf-8');
  const cpuLine = content.split('\n').find((line) => line.startsWith('cpu '));
  if (!cpuLine) return 0;

  const values = cpuLine.trim().split(/\s+/).slice(1).map((value) => Number(value));
  const idle = (values[3] ?? 0) + (values[4] ?? 0);
  const total = values.reduce((sum, value) => sum + value, 0);
  const current: CpuSample = { idle, total };
  const now = Date.now();

  if (!previousCpuSample || (previousCpuSampleAt > 0 && now - previousCpuSampleAt > getHealthPollTtlMs() * 2)) {
    previousCpuSample = current;
    previousCpuSampleAt = now;
    const coreCount = Math.max(cpus().length, 1);
    const fallback = Math.min((await readLoadAverage()) / coreCount, 1) * 100;
    return Math.round(fallback * 10) / 10;
  }

  const totalDelta = current.total - previousCpuSample.total;
  const idleDelta = current.idle - previousCpuSample.idle;
  previousCpuSample = current;
  previousCpuSampleAt = now;

  if (totalDelta <= 0) return 0;
  return Math.round(((totalDelta - idleDelta) / totalDelta) * 1000) / 10;
}

function buildLeakedSpecialists(
  agents: readonly HealthAgentProcess[],
): HealthLeakedSpecialist[] {
  return agents
    .filter((agent) => agent.kind === 'specialist' && agent.lifecycle === 'orphaned')
    .map((agent) => ({
      name: agent.id,
      currentIssue: agent.currentIssue ?? agent.issueId,
      reason: `Advancing session remains live after ${agent.issueId} merged.`,
    }));
}

export function evaluateSeverity(
  thresholds: SystemHealthThresholds,
  data: {
    availableMemoryBytes: number;
    swapUsedPercent: number;
    loadPerCore1m: number;
    overcommitPercent: number;
    leakedSpecialistCount: number;
    smeeRelay: SmeeRelayHealth;
  },
): { severity: SystemHealthSeverity; reasons: string[] } {
  const criticalReasons: string[] = [];
  const warningReasons: string[] = [];

  if (data.availableMemoryBytes < thresholds.memoryAvailableCriticalBytes) {
    criticalReasons.push(`Available RAM is low (${bytesToGb(data.availableMemoryBytes)} GB).`);
  } else if (data.availableMemoryBytes < thresholds.memoryAvailableWarningBytes) {
    warningReasons.push(`Available RAM is tight (${bytesToGb(data.availableMemoryBytes)} GB).`);
  }

  if (data.swapUsedPercent >= thresholds.swapUsedCriticalPercent) {
    criticalReasons.push(`Swap usage is high (${data.swapUsedPercent}%).`);
  } else if (data.swapUsedPercent >= thresholds.swapUsedWarningPercent) {
    warningReasons.push(`Swap usage is elevated (${data.swapUsedPercent}%).`);
  }

  if (data.loadPerCore1m >= thresholds.cpuLoadCriticalPerCore) {
    criticalReasons.push(`CPU load is high (${data.loadPerCore1m.toFixed(2)} per core).`);
  } else if (data.loadPerCore1m >= thresholds.cpuLoadWarningPerCore) {
    warningReasons.push(`CPU load is elevated (${data.loadPerCore1m.toFixed(2)} per core).`);
  }

  if (data.overcommitPercent >= thresholds.overcommitCriticalPercent) {
    criticalReasons.push(`Committed memory exceeds the safe limit (${data.overcommitPercent}%).`);
  } else if (data.overcommitPercent >= thresholds.overcommitWarningPercent) {
    warningReasons.push(`Committed memory is near the limit (${data.overcommitPercent}%).`);
  }

  if (data.leakedSpecialistCount > 0) {
    warningReasons.push(`${data.leakedSpecialistCount} leaked specialist session${data.leakedSpecialistCount === 1 ? '' : 's'} detected.`);
  }

  if (data.smeeRelay.configured && !data.smeeRelay.running) {
    warningReasons.push('smee-client webhook relay is configured but not running.');
  }

  if (criticalReasons.length > 0) {
    return { severity: 'critical', reasons: criticalReasons.concat(warningReasons) };
  }
  if (warningReasons.length > 0) {
    return { severity: 'warning', reasons: warningReasons };
  }
  return { severity: 'normal', reasons: [] };
}

function collectSmeeRelayHealth(): SmeeRelayHealth {
  try {
    if (!isSmeeConfigured()) {
      return {
        configured: false,
        running: false,
        status: 'not_configured',
        message: 'Not configured',
      };
    }

    const running = isSmeeProcessRunning();
    return running
      ? {
          configured: true,
          running: true,
          status: 'running',
          message: 'Running',
        }
      : {
          configured: true,
          running: false,
          status: 'stopped',
          message: 'Configured but not running',
        };
  } catch (err) {
    return {
      configured: false,
      running: false,
      status: 'unknown',
      message: err instanceof Error ? err.message : 'Status check failed',
    };
  }
}

const SPECIALIST_ROLES = new Set(['review', 'test', 'uat']);
let finishedSpecialistIssueIds: ReadonlySet<string> = new Set();
let finishedSpecialistRefresh: Promise<void> | null = null;

type IssueStatesLoader = typeof loadIssueStatesForIssues;

/** At most one background read at a time; a failed read keeps the previous set. */
function refreshFinishedSpecialistIssues(issueIds: readonly string[], load: IssueStatesLoader): void {
  if (finishedSpecialistRefresh) return;
  if (issueIds.length === 0) {
    finishedSpecialistIssueIds = new Set();
    return;
  }
  finishedSpecialistRefresh = load(issueIds, {
    readBranch: async () => null, // merged/closed never depend on the branch
    readPrOutsidePipeline: async () => undefined, // no `git worktree list`
  })
    .then((states) => {
      const finished = new Set<string>();
      for (const [issueId, state] of states) {
        if (state.state === 'merged' || state.state === 'closed') finished.add(issueId.toUpperCase());
      }
      finishedSpecialistIssueIds = finished;
    })
    .catch((error: unknown) => {
      console.warn('[system-health] specialist lifecycle read failed:', error instanceof Error ? error.message : error);
    })
    .finally(() => { finishedSpecialistRefresh = null; });
}

/**
 * PAN-3917 FR-11: a specialist session is leaked when it is still live after
 * its issue's work is over. That used to be read off the review-status row's
 * verdict; it is now derived — the issue's state is `merged` or `closed` while
 * the pane is still running.
 *
 * PAN-6151: read in the background through the git-free batch door; a
 * collection never awaits it, so admission evidence is never held behind
 * forge or git reads. Until the first read completes, specialist panes count
 * as warm.
 */
export function specialistLifecycles(
  panes: readonly BackendPane[],
  load: IssueStatesLoader = loadIssueStatesForIssues,
): ReadonlyMap<string, SpecialistLifecycle> {
  const liveIssueIds = [...new Set(panes
    .filter((pane) => pane.role !== undefined && SPECIALIST_ROLES.has(pane.role) && pane.issue && pane.state !== 'exited')
    .map((pane) => (pane.issue as string).toUpperCase()))];
  refreshFinishedSpecialistIssues(liveIssueIds, load);
  const lifecycles = new Map<string, SpecialistLifecycle>();
  for (const pane of panes) {
    if (pane.role === undefined || !SPECIALIST_ROLES.has(pane.role) || !pane.issue) {
      lifecycles.set(pane.id, 'unknown');
      continue;
    }
    lifecycles.set(pane.id, finishedSpecialistIssueIds.has(pane.issue.toUpperCase()) ? 'orphaned' : 'warm');
  }
  return lifecycles;
}

/** Test seam: forget the finished set and any in-flight refresh. */
export function _resetSpecialistLifecycleCacheForTests(): void {
  finishedSpecialistIssueIds = new Set();
  finishedSpecialistRefresh = null;
}

/** The live inventory, in the shape this service's helpers read. */
function paneAsAgent(pane: BackendPane) {
  const since = pane.stateSince === undefined ? undefined : new Date(pane.stateSince).toISOString();
  return {
    id: pane.id,
    issueId: pane.issue ?? '',
    role: pane.role,
    model: pane.model,
    status: pane.state,
    tmuxActive: pane.state !== 'exited',
    startedAt: since,
    lastActivity: since,
  };
}

/** The work-agent ceiling's count over the live inventory: Overdeck agent panes only. */
export function countAdmittedWorkAgentPanes(panes: readonly BackendPane[], nowMs = Date.now()): number {
  return countAdmittedWorkAgents(panes.filter(isAgentPane).map(paneAsAgent), nowMs);
}

async function collectAgentProcesses(): Promise<{
  agents: HealthAgentProcess[];
  healthAgents: AgentHealthSnapshot[];
  admittedWorkAgentCount: number;
}> {
  const panes = (await getBackendPanes()).filter(isAgentPane);
  const registeredAgents = panes.map(paneAsAgent);
  const nowMs = Date.now();
  const admittedWorkAgentCount = countAdmittedWorkAgentPanes(panes, nowMs);
  const activeAgents = registeredAgents.filter((agent) => agent.status !== 'exited');
  const liveSessions = new Set(
    registeredAgents.filter((agent) => agent.tmuxActive).map((agent) => agent.id),
  );
  const runtimeCensus = await getRuntimeCensus();
  const lifecycles = specialistLifecycles(panes);

  const collected = await Promise.all(
    activeAgents.map(async (agent) => {
      const descendants = descendantPidsForSession(runtimeCensus, agent.id);
      const memoryBytes = [...descendants].reduce(
        (sum, pid) => sum + (runtimeCensus.processesByPid.get(pid)?.rssBytes ?? 0),
        0,
      );
      const lifecycle = lifecycles.get(agent.id) ?? 'unknown';
      const process = {
        id: agent.id,
        issueId: agent.issueId,
        role: agent.role,
        kind: classifyAgentKind(agent.id, agent.role),
        status: agent.status,
        lifecycle,
        tmuxActive: agent.tmuxActive,
        memoryBytes,
        memoryGb: bytesToGb(memoryBytes),
        currentIssue: agent.issueId || undefined,
      } satisfies HealthAgentProcess;
      const health = classifyAgentHealth({
        agentId: agent.id,
        persisted: {
          status: 'available',
          value: {
            id: agent.id,
            issueId: agent.issueId,
            role: agent.role,
            status: agent.status,
            startedAt: agent.startedAt,
            lastActivity: agent.lastActivity,
          },
        },
        runtime: null,
        liveSessions,
        reviewLifecycle: lifecycle,
        nowMs,
      });

      return {
        process,
        health: {
          ...health,
          memoryBytes,
          memoryGb: bytesToGb(memoryBytes),
          ...(agent.issueId ? { currentIssue: agent.issueId } : {}),
        } satisfies AgentHealthSnapshot,
      };
    }),
  );

  return {
    agents: collected.map((entry) => entry.process),
    healthAgents: collected.map((entry) => entry.health),
    admittedWorkAgentCount,
  };
}

function buildTopConsumers(
  agents: HealthAgentProcess[],
  containers: ContainerStats[],
): HealthConsumer[] {
  const agentConsumers = agents.map((agent) => {
    const isSpecialist = agent.kind === 'specialist';
    const leaked = agent.lifecycle === 'orphaned';
    const currentIssue = agent.currentIssue ?? agent.issueId;
    const resolved = currentIssue ? resolveProjectFromIssueSync(currentIssue) : null;
    const specialistType = isSpecialist
      ? agent.id.startsWith('specialist-')
        ? agent.id.replace(/^specialist-/, '')
        : agent.id
      : undefined;

    return {
      id: agent.id,
      label: agent.id,
      type: isSpecialist ? 'specialist' : 'agent',
      memoryBytes: agent.memoryBytes,
      memoryGb: agent.memoryGb,
      issueId: agent.issueId,
      currentIssue: agent.currentIssue,
      leaked,
      killTarget: isSpecialist
        ? {
            kind: 'specialist',
            projectKey: resolved?.projectKey,
            issueId: currentIssue,
            specialistType,
          }
        : {
            kind: 'agent',
            agentId: agent.id,
          },
    } satisfies HealthConsumer;
  });

  const containerConsumers = containers.map((container) => ({
    id: container.id,
    label: container.name,
    type: 'container',
    memoryBytes: container.memoryUsage,
    memoryGb: bytesToGb(container.memoryUsage),
    cpuPercent: container.cpuPercent,
    killTarget: {
      kind: 'container',
      containerId: container.id,
    },
  } satisfies HealthConsumer));

  return [...agentConsumers, ...containerConsumers]
    .sort((a, b) => b.memoryBytes - a.memoryBytes);
}

function createMeasuringSnapshot(): CollectedSystemHealthBundle {
  cachedSystemHealthConfig ??= resolveSystemHealthConfig();
  const updatedAt = new Date().toISOString();
  const smeeRelay = collectSmeeRelayHealth();
  const services = serviceHealth(smeeRelay);
  const base: Omit<SharedSystemHealthSnapshot, 'summary'> = {
    version: 2,
    state: 'measuring',
    updatedAt,
    nextPollMs: cachedSystemHealthConfig.pollSeconds * 1000,
    host: {
      state: 'measuring',
      platform: hostHealthCollector.platform,
      reasons: [{
        code: 'host.sampler.measuring',
        domain: 'host',
        severity: 'info',
        message: 'System health is collecting the initial three samples.',
      }],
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
      reasons: [{
        code: 'admission.sampler.measuring',
        domain: 'admission',
        severity: 'info',
        message: 'Admission capacity is unavailable until the initial health sample is accepted.',
      }],
    },
    agents: [],
    services,
    topConsumers: [],
  };
  const accepted = { ...base, summary: projectLegacySystemHealthSummary(base) };

  return {
    accepted,
    compatibility: {
      severity: 'normal',
      updatedAt,
      admission: { admittedWorkAgentCount: 0 },
      summary: accepted.summary,
      thresholds: cachedSystemHealthConfig.thresholds,
      reasons: accepted.host.reasons.map((reason) => reason.message),
      agents: [],
      leakedSpecialists: [],
      topConsumers: [],
      smeeRelay,
      deployStaleness: null,
    },
  };
}

/** PAN-6151: a collection still running this long logs which phase it waits on. */
export const SLOW_HEALTH_COLLECTION_MS = 5_000;
/** One collection's phases: a duration in ms, or `'pending'` while it runs. */
export type CollectionPhases = Map<string, number | 'pending'>;

export function formatCollectionPhases(phases: CollectionPhases): string {
  return [...phases].map(([name, value]) => `${name}=${value === 'pending' ? 'pending' : `${Math.round(value)}ms`}`).join(' ');
}

/** Marks `name` pending, then records its duration since `startedAt` when `work` settles. */
export function trackCollectionPhase<T>(
  phases: CollectionPhases,
  name: string,
  work: Promise<T>,
  startedAt: number,
  now: () => number = () => performance.now(),
): Promise<T> {
  phases.set(name, 'pending');
  return work.finally(() => { phases.set(name, now() - startedAt); });
}

export interface SlowCollectionWatchDeps {
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
  readonly setTimeout?: (callback: () => void, ms: number) => unknown;
  readonly clearTimeout?: (handle: unknown) => void;
}

/**
 * PAN-6151: at SLOW_HEALTH_COLLECTION_MS, warn once with the phases still pending,
 * so a hung collection names its phase. The returned finish() clears the timer and,
 * when the collection took SLOW_HEALTH_COLLECTION_MS or longer, warns with every duration.
 */
export function watchSlowCollection(
  phases: CollectionPhases,
  startedAt: number,
  deps: SlowCollectionWatchDeps = {},
): () => void {
  const now = deps.now ?? (() => performance.now());
  const warn = deps.warn ?? ((message: string) => console.warn(message));
  const schedule = deps.setTimeout ?? ((callback: () => void, ms: number) => {
    const handle = setTimeout(callback, ms);
    handle.unref?.();
    return handle;
  });
  const cancel = deps.clearTimeout ?? ((handle: unknown) => clearTimeout(handle as ReturnType<typeof setTimeout>));
  let finished = false;
  const handle = schedule(() => {
    if (finished) return;
    warn(`[system-health] collection still running after ${SLOW_HEALTH_COLLECTION_MS}ms: ${formatCollectionPhases(phases)}`);
  }, SLOW_HEALTH_COLLECTION_MS);
  return () => {
    if (finished) return;
    finished = true;
    cancel(handle);
    const total = now() - startedAt;
    if (total >= SLOW_HEALTH_COLLECTION_MS) {
      warn(`[system-health] slow collection ${Math.round(total)}ms: ${formatCollectionPhases(phases)}`);
    }
  };
}

export async function collectSystemHealth(): Promise<CollectedSystemHealthBundle> {
  await ensureResourceConfigLoaded();
  const startedAt = performance.now();
  const phases: CollectionPhases = new Map();
  const finish = watchSlowCollection(phases, startedAt);
  const [sample, agentProcesses, containers, deployStaleness] = await Promise.all([
    trackCollectionPhase(phases, 'host', hostHealthCollector.sample(previousHostMetricSample), startedAt),
    trackCollectionPhase(phases, 'agents', collectAgentProcesses(), startedAt),
    trackCollectionPhase(phases, 'docker', Promise.resolve(getDockerStatsCollector().getStats()), startedAt),
    trackCollectionPhase(phases, 'deploy', getDeployStaleness(), startedAt),
  ]).finally(finish);
  previousHostMetricSample = sample;

  const config = cachedSystemHealthConfig!;
  const host = evaluateHostPressure(sample, config.thresholds);
  const smeeRelay = collectSmeeRelayHealth();
  const services = serviceHealth(smeeRelay);
  const consumers = buildTopConsumers(agentProcesses.agents, containers);
  const state = overallHealthState(host.state, agentProcesses.healthAgents, services);
  const reasons = acceptedReasons(state, host.reasons, agentProcesses.healthAgents, services);
  const updatedAt = new Date(sample.sampledAtMs).toISOString();
  const base: Omit<SharedSystemHealthSnapshot, 'summary'> = {
    version: 2,
    state,
    updatedAt,
    nextPollMs: config.pollSeconds * 1000,
    host: {
      state: host.state,
      platform: sample.platform,
      reasons: host.reasons,
      metrics: hostMetrics(sample),
    },
    admission: {
      ...host.admission,
      admittedWorkAgentCount: agentProcesses.admittedWorkAgentCount,
    },
    agents: agentProcesses.healthAgents,
    services,
    topConsumers: consumers,
  };
  const accepted = { ...base, summary: projectLegacySystemHealthSummary(base) };
  const sortedAgents = [...agentProcesses.agents]
    .sort((left, right) => right.memoryBytes - left.memoryBytes);
  const leakedSpecialists = buildLeakedSpecialists(sortedAgents);

  return {
    accepted,
    compatibility: {
      severity: stateToLegacySeverity(state),
      updatedAt,
      admission: {
        admittedWorkAgentCount: agentProcesses.admittedWorkAgentCount,
      },
      summary: accepted.summary,
      thresholds: config.thresholds,
      reasons: reasons.map((reason) => reason.message),
      agents: sortedAgents,
      leakedSpecialists,
      topConsumers: consumers.slice(0, 10),
      smeeRelay,
      deployStaleness,
    },
  };
}

async function collectRawSystemHealth(): Promise<RawHealthAssessment<CollectedSystemHealthBundle>> {
  const bundle = await collectSystemHealth();
  const reasons = acceptedReasons(
    bundle.accepted.state,
    bundle.accepted.host.reasons,
    bundle.accepted.agents,
    bundle.accepted.services,
  );
  return {
    status: 'valid',
    assessment: {
      state: bundle.accepted.state,
      reasons,
      metrics: bundle,
      sampledAt: bundle.accepted.updatedAt,
    },
  };
}

export function buildSystemHealthTransitionPayload(
  transition: {
    version: number;
    previousState: HealthState;
    state: HealthState;
    reasonCodes: string[];
    acceptedAt: string;
  },
  leakedSpecialistCount: number,
) {
  return {
    version: 2 as const,
    transitionVersion: transition.version,
    previousSeverity: stateToLegacySeverity(transition.previousState),
    severity: stateToLegacySeverity(transition.state),
    previousState: transition.previousState,
    state: transition.state,
    reasons: transition.reasonCodes,
    reasonCodes: transition.reasonCodes,
    acceptedAt: transition.acceptedAt,
    leakedSpecialistCount,
  };
}

async function publishSystemHealthTransition(
  transition: {
    version: number;
    previousState: HealthState;
    state: HealthState;
    reasonCodes: string[];
    acceptedAt: string;
  },
): Promise<void> {
  const accepted = systemHealthSampler?.getSnapshot();
  try {
    const store = eventStorePromise ??= initEventStore();
    await (await store).appendAsync({
      type: 'system.health_severity_changed',
      timestamp: transition.acceptedAt,
      payload: buildSystemHealthTransitionPayload(
        transition,
        accepted?.metrics.accepted.summary.leakedSpecialistCount ?? 0,
      ),
    } as never);
  } catch (err) {
    console.error('[system-health] Failed to append accepted transition event:', err);
  }
}

function getSystemHealthSampler(): SystemHealthSampler<CollectedSystemHealthBundle> {
  if (!systemHealthSampler) {
    const config = cachedSystemHealthConfig ?? resolveSystemHealthConfig();
    cachedSystemHealthConfig = config;
    systemHealthSampler = createSystemHealthSampler({
      collect: collectRawSystemHealth,
      measuringMetrics: createMeasuringSnapshot,
      pollIntervalMs: config.pollSeconds * 1000,
      onTransition: publishSystemHealthTransition,
    });
  }
  return systemHealthSampler;
}

export async function getSystemHealthEvidenceSnapshot(): Promise<SystemHealthEvidenceSnapshot> {
  const assessment = getSystemHealthSampler().getSnapshot();
  return {
    accepted: assessment.metrics.accepted,
    compatibility: {
      ...assessment.metrics.compatibility,
      state: assessment.state,
      structuredReasons: assessment.reasons,
      freshness: assessment.freshness,
      transitionVersion: assessment.transitionVersion,
    },
  };
}

export async function getAcceptedSystemHealthSnapshot(): Promise<SharedSystemHealthSnapshot> {
  return (await getSystemHealthEvidenceSnapshot()).accepted;
}

export async function getSystemHealthSnapshot(): Promise<SystemHealthSnapshot> {
  return (await getSystemHealthEvidenceSnapshot()).compatibility;
}

/** PAN-5224: max age of the accepted sample that may vouch for the relay (4 × the 15 s poll). */
export const WEBHOOK_RELAY_SAMPLE_MAX_AGE_MS = 60_000;

/**
 * PAN-5224: whether a fresh accepted sample shows the webhook relay running.
 * In-memory. A `measuring` (no sample yet) or `stale` (last collection
 * failed) assessment, or one older than 60 s (collection hung), reads false.
 */
export function isWebhookRelayRunningInLastSample(nowMs = Date.now()): boolean {
  const assessment = getSystemHealthSampler().getSnapshot();
  if (assessment.freshness.status !== 'fresh') return false;
  const observedAt = Date.parse(assessment.freshness.observedAt);
  if (!Number.isFinite(observedAt) || nowMs - observedAt > WEBHOOK_RELAY_SAMPLE_MAX_AGE_MS) return false;
  return (assessment.metrics.accepted.services ?? [])
    .some((service) => service.id === 'smee-relay' && service.status === 'running');
}
