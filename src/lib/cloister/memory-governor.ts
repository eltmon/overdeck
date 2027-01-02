import { Effect } from 'effect';
import { execFile } from 'node:child_process';
import { cpus, loadavg, platform } from 'node:os';
import { promisify } from 'node:util';
import { readProcMemory } from '../../dashboard/server/services/system-health-service.js';
import { loadConfigSync } from '../config-yaml/load.js';
import { readCpuPsi } from '../system-health/cpu-psi.js';
import { loadCloisterConfigSync } from './config.js';
import { getDockerStatsCollector } from '../../dashboard/server/routes/resources/shared.js';
import { getResourceStacks, type ResourceStack, type StackContainerResource } from '../../dashboard/server/routes/resources/stacks.js';
import { listRunningAgents } from '../agents/queries.js';
import { isFlywheelStartedBy } from '../agents/provenance.js';
import { listLiveAgentIds } from '../terminal-backends/inventory.js';
import { getAgentRuntimeStateSync } from '../agents/runtime-state.js';
import { logDeaconEvent } from '../persistent-logger.js';
import { setAgentPaused, GOVERNOR_SLOT_PAUSE_REASON_PREFIX } from '../agents/agent-state.js';
import { stopAgent } from '../agents/termination.js';
import {
  getCachedMemoryVerdict,
  setCachedMemoryVerdict,
  type GovernorTrigger,
  type GovernorTriggerKind,
  type MemoryPressureBand,
  type MemoryPressureThresholds,
  type MemoryVerdict,
} from './memory-verdict-cache.js';

const execFileAsync = promisify(execFile);

const GIB = 1024 ** 3;

// Re-exported for backward compatibility — memory-verdict-cache.ts is now the
// canonical source (it must have no imports of its own to stay cycle-free).
export type { GovernorTrigger, GovernorTriggerKind, MemoryPressureBand, MemoryPressureThresholds, MemoryVerdict };
export { getCachedMemoryVerdict };

/**
 * Shared memory-pressure predicate — the single source of truth for both the
 * HTTP spawn path (evaluateSpawnGuardrails) and the deacon's autonomous
 * resume/dispatch path (PAN-2500). Never fork this comparison.
 *
 * This is the HTTP path's threshold pair (memoryWarnGb/memoryBlockGb, read
 * via the dashboard's getResourceConfig() cache) — stateless and unrelated to
 * the governor's own hysteresis bands below. evaluateSpawnGuardrails must stay
 * behavior-preserving, so this function is never touched by the governor.
 */
export function classifyMemoryPressure(
  availableBytes: number,
  thresholds: MemoryPressureThresholds,
): MemoryPressureBand {
  if (availableBytes < thresholds.criticalBytes) return 'hard';
  if (availableBytes < thresholds.warningBytes) return 'soft';
  return 'ok';
}

// --- PAN-2500 hysteresis-bands ---------------------------------------------
//
// The deacon governor uses its OWN three reserve thresholds (config-yaml
// resources.governor{Soft,Hard,Recovery}ReserveGb — NOT memoryWarnGb/
// memoryBlockGb, which belong to the unrelated HTTP-path predicate above) and
// a small state machine so it never oscillates. Memory pressure can hold or
// shed. CPU saturation only holds admissions because running work self-heals
// as it finishes; re-admission waits for lower CPU pressure as well as memory
// runway. PAN-4311: the CPU signal is PSI `some avg60` (it excludes IO wait,
// which inflates load average); load per core applies only without PSI.
//
// PAN-4267: macOS has no PSI and allocates swap on demand, so a low free-swap
// share is not pressure there (swapGrowsOnDemand disables the swap/PSI hold
// path entirely on darwin). Its stall signal is instead the kernel's own
// memorystatus pressure level: 'critical' sheds immediately regardless of the
// memory reserves, and 'normal' counts as calm for the holding re-admit window.

export type GovernorMode = 'admitting' | 'holding' | 'shedding';

export interface GovernorReserves {
  softBytes: number;
  hardBytes: number;
  recoveryBytes: number;
}

export interface GovernorRunway {
  swapTotalBytes: number;
  swapFreeBytes: number;
  psiFullAvg10: number | null;
  loadPerCore: number | null;
  /** PAN-4311: CPU PSI `some avg60`, percent; null/absent falls back to loadPerCore. */
  psiCpuSomeAvg60?: number | null;
  macPressureLevel?: 'normal' | 'warn' | 'critical' | null;
  swapGrowsOnDemand?: boolean;
}

export interface GovernorRunwayThresholds {
  swapSoftFreePercent: number;
  swapRecoveryFreePercent: number;
  psiFullShedAvg10: number;
  cpuSoftLoadPerCore: number;
  cpuRecoveryLoadPerCore: number;
  cpuPsiHoldAvg60: number;
  cpuPsiRecoveryAvg60: number;
}

export interface GovernorPsiCalmConfig {
  readmitAvg10: number;
  windowMs: number;
}

let governorMode: GovernorMode = 'admitting';
let governorTrigger: GovernorTrigger | null = null;
let psiCalmSinceMs: number | null = null;

export interface GovernorTriggerSeed {
  kind: GovernorTriggerKind;
  readingBytes: number | null;
  thresholdBytes: number;
  cpuSignal?: 'psi-some-avg60' | 'load-per-core';
  cpuReading?: number;
  cpuThreshold?: number;
}

export interface GovernorTransition {
  mode: GovernorMode;
  trigger: GovernorTriggerSeed | null;
}

/** Test-only: reset the module-level hysteresis state between test cases. */
export function resetGovernorModeForTests(): void {
  governorMode = 'admitting';
  governorTrigger = null;
  psiCalmSinceMs = null;
  setCachedMemoryVerdict(null);
}

export function readGovernorReserves(): GovernorReserves {
  const resources = loadConfigSync().config.resources;
  return {
    softBytes: resources.governorSoftReserveGb * GIB,
    hardBytes: resources.governorHardReserveGb * GIB,
    recoveryBytes: resources.governorRecoveryReserveGb * GIB,
  };
}

/** PAN-3550: the activity-feed warn reserve, always above the SOFT reserve. */
export function readGovernorWatchReserveBytes(): number {
  return loadConfigSync().config.resources.governorWatchReserveGb * GIB;
}

function readGovernorRunwayThresholds(): GovernorRunwayThresholds {
  const resources = loadConfigSync().config.resources;
  return {
    swapSoftFreePercent: resources.governorSwapSoftFreePercent,
    swapRecoveryFreePercent: resources.governorSwapRecoveryFreePercent,
    psiFullShedAvg10: resources.governorPsiFullShedAvg10,
    cpuSoftLoadPerCore: resources.governorCpuSoftLoadPerCore,
    cpuRecoveryLoadPerCore: resources.governorCpuRecoveryLoadPerCore,
    cpuPsiHoldAvg60: resources.governorCpuPsiHoldAvg60,
    cpuPsiRecoveryAvg60: resources.governorCpuPsiRecoveryAvg60,
  };
}

export function readGovernorPsiCalmConfig(): GovernorPsiCalmConfig {
  const resources = loadConfigSync().config.resources;
  return {
    readmitAvg10: resources.governorPsiCalmReadmitAvg10,
    windowMs: resources.governorPsiCalmWindowMs,
  };
}

/**
 * Pure hysteresis transition: given the current MemAvailable, the governor's
 * three reserves, and the previous mode, decide the next mode. RECOVERY only
 * re-admits from a held/shedding state; HARD sheds; between HARD and RECOVERY
 * a previously-admitting governor holds once it crosses SOFT, and a
 * previously-held/shedding governor never re-admits early (no oscillation).
 */
export function nextGovernorMode(
  availableBytes: number,
  reserves: GovernorReserves,
  previousMode: GovernorMode,
): GovernorMode {
  if (availableBytes >= reserves.recoveryBytes) return 'admitting';
  if (availableBytes < reserves.hardBytes) return 'shedding';
  if (previousMode === 'admitting') {
    return availableBytes < reserves.softBytes ? 'holding' : 'admitting';
  }
  return 'holding';
}

/**
 * The CPU reading and the threshold that applies to it: PSI `some avg60` when
 * present, else load per core. An admitting governor compares against the
 * hold threshold; a held one against the lower recovery threshold.
 */
function cpuPressureAgainst(
  runway: Pick<GovernorRunway, 'psiCpuSomeAvg60' | 'loadPerCore'>,
  thresholds: GovernorRunwayThresholds,
  admitting: boolean,
): { signal: 'psi-some-avg60' | 'load-per-core'; reading: number; threshold: number } | null {
  if (runway.psiCpuSomeAvg60 != null) {
    return {
      signal: 'psi-some-avg60',
      reading: runway.psiCpuSomeAvg60,
      threshold: admitting ? thresholds.cpuPsiHoldAvg60 : thresholds.cpuPsiRecoveryAvg60,
    };
  }
  if (runway.loadPerCore != null) {
    return {
      signal: 'load-per-core',
      reading: runway.loadPerCore,
      threshold: admitting ? thresholds.cpuSoftLoadPerCore : thresholds.cpuRecoveryLoadPerCore,
    };
  }
  return null;
}

export function nextGovernorModeWithRunway(
  availableBytes: number,
  reserves: GovernorReserves,
  runway: GovernorRunway,
  runwayThresholds: GovernorRunwayThresholds,
  previousMode: GovernorMode,
): GovernorTransition {
  const memoryMode = nextGovernorMode(availableBytes, reserves, previousMode);
  const memoryTrigger: GovernorTriggerSeed | null = availableBytes < reserves.hardBytes
    ? { kind: 'hard', readingBytes: availableBytes, thresholdBytes: reserves.hardBytes }
    : previousMode === 'admitting' && memoryMode === 'holding'
      ? { kind: 'soft-dip', readingBytes: availableBytes, thresholdBytes: reserves.softBytes }
      : null;
  const swapEnabled = runway.swapTotalBytes > 0 && !runway.swapGrowsOnDemand;
  const swapSoftBytes = runway.swapTotalBytes * runwayThresholds.swapSoftFreePercent / 100;
  const swapRecoveryBytes = runway.swapTotalBytes * runwayThresholds.swapRecoveryFreePercent / 100;
  const activeSwapThresholdBytes = previousMode === 'admitting' ? swapSoftBytes : swapRecoveryBytes;
  const swapLow = swapEnabled && runway.swapFreeBytes < activeSwapThresholdBytes;
  const psiShed = swapLow
    && runway.psiFullAvg10 != null
    && runway.psiFullAvg10 >= runwayThresholds.psiFullShedAvg10;
  const cpu = cpuPressureAgainst(runway, runwayThresholds, previousMode === 'admitting');
  const cpuSaturated = cpu != null && cpu.reading >= cpu.threshold;
  // PAN-4311 D5: a CPU-caused hold names CPU; while memory also holds, memory wins.
  const cpuTrigger: GovernorTriggerSeed | null = cpuSaturated && memoryMode !== 'holding'
    ? {
        kind: 'cpu',
        readingBytes: 0,
        thresholdBytes: 0,
        cpuSignal: cpu.signal,
        cpuReading: cpu.reading,
        cpuThreshold: cpu.threshold,
      }
    : null;

  if (memoryMode === 'shedding') return { mode: 'shedding', trigger: memoryTrigger };
  if (runway.macPressureLevel === 'critical') {
    return {
      mode: 'shedding',
      trigger: { kind: 'mac-pressure-critical', readingBytes: availableBytes, thresholdBytes: reserves.hardBytes },
    };
  }
  if (psiShed) {
    return {
      mode: 'shedding',
      trigger: { kind: 'swap-psi', readingBytes: runway.swapFreeBytes, thresholdBytes: activeSwapThresholdBytes },
    };
  }
  // Operator-approved correction (PAN-3485 follow-up, 2026-08-02): swap
  // RESIDENCY is not pressure. Pages swapped during a leak era sit idle for
  // weeks while PSI pins at 0.00 — and holding admissions for them wedges the
  // entire pipeline (sweeper re-drives, yield-unpauses, resume gates all
  // deferred for weeks on this host). Low swap now matters only with live
  // stall evidence: PSI at/above the shed threshold sheds above; below it we
  // admit. When PSI is UNAVAILABLE we cannot prove safety, so the
  // conservative hold (with its swap-recovery hysteresis) still stands.
  if (swapLow && runway.psiFullAvg10 == null) {
    return {
      mode: 'holding',
      trigger: { kind: 'psi-unavailable', readingBytes: runway.swapFreeBytes, thresholdBytes: activeSwapThresholdBytes },
    };
  }
  if (cpuSaturated) return { mode: 'holding', trigger: memoryTrigger ?? cpuTrigger };
  return { mode: memoryMode, trigger: memoryTrigger };
}

function bandForGovernorMode(mode: GovernorMode): MemoryPressureBand {
  if (mode === 'shedding') return 'hard';
  if (mode === 'holding') return 'soft';
  return 'ok';
}

/**
 * PAN-7076: the verdict when macOS gave no usable available-memory reading. The
 * hysteresis does not step, so an unknown reading neither starts nor ends a hold.
 * The kernel's own critical level still sheds, because it needs no reading.
 */
function unknownMemoryVerdict(
  snapshot: Awaited<ReturnType<typeof readProcMemory>>,
  reserves: GovernorReserves,
  reading: { loadPerCore: number | null; cpuPsi: Awaited<ReturnType<typeof readCpuPsi>>; now: number },
): MemoryVerdict {
  if (snapshot.macPressureLevel === 'critical') {
    if (governorTrigger?.kind !== 'mac-pressure-critical') {
      governorTrigger = { kind: 'mac-pressure-critical', readingBytes: null, thresholdBytes: reserves.hardBytes, at: reading.now };
    }
    governorMode = 'shedding';
  }
  psiCalmSinceMs = null;
  const verdict: MemoryVerdict = {
    band: bandForGovernorMode(governorMode),
    availableBytes: null,
    thresholds: { warningBytes: reserves.softBytes, criticalBytes: reserves.hardBytes },
    swapTotalBytes: snapshot.swapTotal ?? undefined,
    swapFreeBytes: snapshot.swapFree ?? undefined,
    psiSomeAvg10: snapshot.psiSomeAvg10,
    psiFullAvg10: snapshot.psiFullAvg10,
    loadPerCore: reading.loadPerCore,
    psiCpuSomeAvg10: reading.cpuPsi.someAvg10,
    psiCpuSomeAvg60: reading.cpuPsi.someAvg60,
    trigger: governorTrigger,
    macPressureLevel: snapshot.macPressureLevel,
  };
  setCachedMemoryVerdict(verdict);
  return verdict;
}

/** What an automatic resume may act on: unknown memory is not a yes, so the caller waits and asks again. */
export function automaticResumeBand(verdict: Pick<MemoryVerdict, 'band' | 'availableBytes'>): MemoryPressureBand | 'unknown' {
  return verdict.availableBytes === null ? 'unknown' : verdict.band;
}

/**
 * Read live MemAvailable via the existing async /proc parser and run it
 * through the governor's hysteresis state machine. `band` mirrors the mode
 * ('admitting'->'ok', 'holding'->'soft', 'shedding'->'hard') so existing
 * consumers (wire-deacon-gate) are unaffected by the upgrade from the
 * mem-governor-module placeholder thresholds to these dedicated reserves.
 */
export async function assessMemoryPressure(): Promise<MemoryVerdict> {
  const reserves = readGovernorReserves();
  const runwayThresholds = readGovernorRunwayThresholds();
  const psiCalmConfig = readGovernorPsiCalmConfig();
  const snapshot = await readProcMemory();
  // PAN-8335: os.loadavg() is always 0 on Windows, so the load is unknown there.
  const loadPerCore = platform() === 'win32' ? null : loadavg()[0] / Math.max(1, cpus().length);
  const cpuPsi = await readCpuPsi();
  const now = Date.now();
  if (snapshot.memAvailable === null) {
    return unknownMemoryVerdict(snapshot, reserves, { loadPerCore, cpuPsi, now });
  }
  const psiIsCalm = (snapshot.psiFullAvg10 != null && snapshot.psiFullAvg10 < psiCalmConfig.readmitAvg10)
    || snapshot.macPressureLevel === 'normal';
  const previousMode = governorMode;
  const transition = nextGovernorModeWithRunway(
    snapshot.memAvailable,
    reserves,
    {
      // PAN-8335: an unknown page file never holds.
      swapTotalBytes: snapshot.swapTotal ?? 0,
      swapFreeBytes: snapshot.swapFree ?? 0,
      psiFullAvg10: snapshot.psiFullAvg10,
      loadPerCore,
      psiCpuSomeAvg60: cpuPsi.someAvg60,
      macPressureLevel: snapshot.macPressureLevel,
      swapGrowsOnDemand: snapshot.swapGrowsOnDemand,
    },
    runwayThresholds,
    governorMode,
  );
  governorMode = transition.mode;
  const triggerKindChanged = transition.trigger != null
    && transition.trigger.kind !== governorTrigger?.kind;
  const pressureStateChanged = governorMode !== 'admitting'
    && (previousMode !== governorMode || triggerKindChanged);
  if (governorMode === 'admitting') {
    governorTrigger = null;
  } else if (
    transition.trigger
    && (previousMode === 'admitting' || transition.trigger.kind !== governorTrigger?.kind)
  ) {
    governorTrigger = { ...transition.trigger, at: now };
  }
  if (governorMode === 'admitting') {
    psiCalmSinceMs = null;
  } else if (pressureStateChanged) {
    psiCalmSinceMs = psiIsCalm ? now : null;
  } else if (psiIsCalm) {
    psiCalmSinceMs ??= now;
  } else {
    psiCalmSinceMs = null;
  }
  const cpuRecovery = cpuPressureAgainst({ psiCpuSomeAvg60: cpuPsi.someAvg60, loadPerCore }, runwayThresholds, false);
  const cpuBelowRecovery = cpuRecovery == null || cpuRecovery.reading < cpuRecovery.threshold;
  if (
    governorMode === 'holding'
    && psiCalmSinceMs != null
    && now - psiCalmSinceMs >= psiCalmConfig.windowMs
    && snapshot.memAvailable >= reserves.softBytes
    && cpuBelowRecovery
  ) {
    governorMode = 'admitting';
    governorTrigger = null;
    psiCalmSinceMs = null;
  }
  const verdict: MemoryVerdict = {
    band: bandForGovernorMode(governorMode),
    availableBytes: snapshot.memAvailable,
    thresholds: { warningBytes: reserves.softBytes, criticalBytes: reserves.hardBytes },
    swapTotalBytes: snapshot.swapTotal ?? undefined,
    swapFreeBytes: snapshot.swapFree ?? undefined,
    psiSomeAvg10: snapshot.psiSomeAvg10,
    psiFullAvg10: snapshot.psiFullAvg10,
    loadPerCore,
    psiCpuSomeAvg10: cpuPsi.someAvg10,
    psiCpuSomeAvg60: cpuPsi.someAvg60,
    trigger: governorTrigger,
    macPressureLevel: snapshot.macPressureLevel,
  };
  setCachedMemoryVerdict(verdict);
  return verdict;
}

// --- PAN-2500 footprint-budget ----------------------------------------------
//
// Gigabyte-budget admission: estimate the footprint an about-to-be-admitted
// agent will hold, and admit only if it fits under the SOFT reserve. The
// docker-stack RSS (#2464 attribution, reused via getResourceStacks) is the
// learned signal — reused across agents in the same project, since a new
// agent's own stack doesn't exist yet to measure. A configured per-role
// cold-start default (NFR-3: no inline literal) covers the case where no
// live stack exists yet for the project.

export type FootprintRole = 'work' | 'review' | 'test';

// --- PAN-2500 tiered-eviction ------------------------------------------------
//
// Nothing calls shed() today. It is meant for HARD pressure, reclaiming cheapest-value-first: merged/
// closed docker stacks (pure reclaim, no running work lost) before pausing an
// idle work agent (frees claude RSS, resumable via --resume once RECOVERY is
// crossed). Never an operator-attached agent or a core service. Never
// `docker pause` to reclaim RAM (retains RSS) — only `docker stop`.

export interface ShedResult {
  stoppedStacks: string[];
  pausedAgents: string[];
}

interface ShedCandidateAgent {
  id: string;
  issueId: string;
  startedBy?: string | null;
}

export interface ShedAgentLike {
  issueId?: string | null;
  /** The agent has a live pane on the selected terminal backend (Herdr or tmux). */
  hasLivePane?: boolean;
  /** @deprecated tmux-only name; read as a fallback when `hasLivePane` is unset. */
  hasLiveTmuxSession?: boolean;
}

/**
 * Pure core: which merged/closed stacks are safe to stop.
 *
 * This mirrors reclaim.ts's isClosedStack (stack.state === 'merged') + live-
 * issue exclusion exactly, rather than importing buildReclaimPayload directly:
 * the root tsconfig.json excludes src/dashboard/**, so any import from
 * reclaim.ts pulls its unrelated deleteResourceVenvEffect (a pre-existing,
 * out-of-scope HttpRouter.schemaParams type error under the ROOT tsconfig's
 * effect resolution — that route typechecks fine under the dashboard's own
 * tsconfig/node_modules) into this module's compilation graph and breaks the
 * build. Keep this predicate in sync with reclaim.ts's isClosedStack if that
 * definition ever changes.
 */
export function selectStackShedCandidates(
  stacks: readonly ResourceStack[],
  runningAgents: readonly ShedAgentLike[],
): ResourceStack[] {
  const liveIssueIds = new Set(
    runningAgents
      .filter((agent) => (agent.hasLivePane ?? agent.hasLiveTmuxSession) === true)
      .map((agent) => agent.issueId?.toUpperCase())
      .filter((issueId): issueId is string => Boolean(issueId)),
  );
  return stacks.filter(
    (stack) => stack.issueId && stack.state === 'merged' && !liveIssueIds.has(stack.issueId.toUpperCase()),
  );
}

/**
 * Pure core: the next idle work agent to pause, exempting operator-started
 * agents (PAN-1812/PAN-3634: eligible iff startedBy is 'flywheel:'-provenanced;
 * mirrors emergencyBrake's exemption in concurrency.ts — duplicated rather
 * than imported to avoid a memory-governor <-> concurrency circular import)
 * and any agent not in an 'idle' runtime state.
 */
export function selectAgentToPause(
  candidates: readonly ShedCandidateAgent[],
  isIdle: (agentId: string) => boolean,
  exemptOperatorStarted: boolean,
): ShedCandidateAgent | null {
  const eligible = exemptOperatorStarted
    ? candidates.filter((a) => isFlywheelStartedBy(a.startedBy))
    : candidates;
  return eligible.find((a) => isIdle(a.id)) ?? null;
}

async function stopStackContainers(stack: ResourceStack): Promise<void> {
  for (const service of stack.services) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(service.id)) continue;
    try {
      await execFileAsync('docker', ['stop', '--time', '30', service.id], { encoding: 'utf-8', timeout: 35000 });
    } catch {
      // Best effort — a container already stopped or gone is not a shed failure.
    }
  }
}

/** PAN-7055: one deacon log line for each thing shed: what, why, and the memory before. */
function logShed(what: string, why: string, availableBytes: number | null | undefined): void {
  const before = availableBytes == null ? 'unknown' : `${(availableBytes / GIB).toFixed(1)} GiB`;
  logDeaconEvent(`[deacon] memory-shed: ${what}: ${why} (${before} available before)`);
}

/**
 * Reclaim under HARD pressure. Stops ALL merged/closed stacks unconditionally
 * (pure reclaim, cheap), then — only if still HARD afterward — pauses idle
 * work agents one at a time, re-checking memory pressure after each pause,
 * until it clears HARD or no eligible idle agent remains.
 * Logs every action, or one line when it stopped nothing (PAN-7055).
 */
export async function shed(): Promise<ShedResult> {
  const result = await shedUnderPressure();
  if (result.stoppedStacks.length === 0 && result.pausedAgents.length === 0) {
    logShed('nothing', 'no merged stack and no idle session was eligible', getCachedMemoryVerdict()?.availableBytes);
  }
  return result;
}

async function shedUnderPressure(): Promise<ShedResult> {
  const result: ShedResult = { stoppedStacks: [], pausedAgents: [] };

  const containers = getDockerStatsCollector().getStats() as unknown as StackContainerResource[];
  const stacks = await getResourceStacks(containers);
  // Live = present in the selected backend's inventory (#4109), not the
  // tmux-only `tmuxActive` flag, which is false for every Herdr agent.
  //
  // Stack shed: a merged stack is protected when any agent for its issue is
  // listed by the inventory OR has a `running` row. The row covers what the
  // inventory cannot vouch for (backend unreadable, a legacy tmux agent on a
  // Herdr host), so unknown liveness protects and reclaim keeps working under
  // pressure (#4114 review).
  //
  // Agent pause: only agents the inventory lists. An unreadable inventory
  // pauses nothing — a Herdr stop whose pane close fails rewrites state while
  // the harness keeps running (PAN-3966).
  const liveIds = await listLiveAgentIds();
  if (liveIds === null) {
    console.warn('[memory-governor] Terminal backend inventory unreadable — running rows protect stacks; the agent pause is skipped (liveness unknown)');
  }
  const allAgents = await Effect.runPromise(listRunningAgents());
  const agentsLike: ShedAgentLike[] = allAgents.map((a) => ({
    issueId: a.issueId,
    hasLivePane: a.status === 'running' || liveIds?.has(a.id) === true,
  }));
  const runningAgents = liveIds === null ? [] : allAgents.filter((a) => liveIds.has(a.id));

  for (const stack of selectStackShedCandidates(stacks, agentsLike)) {
    // No reading is taken between stacks: this is the reading that led to the shed.
    logShed(`stopping the Docker stack of ${stack.issueId}`, 'its issue is merged', getCachedMemoryVerdict()?.availableBytes);
    await stopStackContainers(stack);
    if (stack.issueId) result.stoppedStacks.push(stack.issueId);
  }

  let verdict = await assessMemoryPressure();
  if (verdict.band !== 'hard') return result;

  // PAN-2579 (PAN-3917: idleness, not a stored verdict, names the warm set):
  // warm-idle advancing sessions are the cheapest agent shed —
  // killing one loses no state (the next dispatch resumes the saved session with
  // its context) while an active work agent's pause loses momentum. Shed them
  // before touching any work agent. This shed — plus a reboot — is the ONLY
  // sanctioned way a warm session dies (see docs/ROLES.md warm-by-default policy).
  try {
    const { listSessionNames, killSession } = await import('../tmux.js');
    const { selectIdleAdvancingSessions } = await import('./reap-terminal-sessions.js');
    const { isIdle } = await import('../agents/liveness.js');
    const { Effect } = await import('effect');
    const aliveSessions = await Effect.runPromise(listSessionNames());
    const warmIdle = selectIdleAdvancingSessions([...aliveSessions], (agentId) => isIdle(agentId));
    for (const session of warmIdle) {
      if (verdict.band !== 'hard') break;
      try {
        await Effect.runPromise(killSession(session));
        result.pausedAgents.push(session);
        logShed(`stopped session ${session}`, 'it was idle and resumes with its context', verdict.availableBytes);
      } catch (err) {
        console.warn(`[memory-governor] Failed to shed warm-idle session ${session}: ${err instanceof Error ? err.message : String(err)}`);
      }
      verdict = await assessMemoryPressure();
    }
  } catch (err) {
    console.warn(`[memory-governor] Warm-idle shed step failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
  }
  if (verdict.band !== 'hard') return result;

  const exemptOperatorStarted = loadCloisterConfigSync().concurrency?.exempt_operator_started;
  const workAgents: ShedCandidateAgent[] = runningAgents
    .filter((a) => a.role === 'work')
    .map((a) => ({ id: a.id, issueId: a.issueId, startedBy: a.startedBy }));
  const paused = new Set<string>();

  while (verdict.band === 'hard') {
    const next = selectAgentToPause(
      workAgents.filter((a) => !paused.has(a.id)),
      (agentId) => getAgentRuntimeStateSync(agentId)?.state === 'idle',
      exemptOperatorStarted ?? true,
    );
    if (!next) break;
    await Effect.runPromise(setAgentPaused(next.id, `${GOVERNOR_SLOT_PAUSE_REASON_PREFIX} memory pressure — shed under HARD reserve`, true));
    await Effect.runPromise(stopAgent(next.id));
    logShed(`paused ${next.id}`, 'it was the next idle work agent', verdict.availableBytes);
    paused.add(next.id);
    result.pausedAgents.push(next.id);
    verdict = await assessMemoryPressure();
  }

  return result;
}
