/**
 * PAN-3550: Activity-feed signals for memory pressure. Runs every 15 seconds
 * in the deacon child, independent of the 60s patrol, to warn before the kernel acts.
 *
 * Three levels: ok → watch (warn), holding (soft band, warn), shedding (hard band, error).
 * Transition-only emit: one row per level change, never repeats while the level persists.
 * A hold is keyed by its trigger kind too, so a CPU hold after a memory hold
 * (or the reverse) gets its own row (PAN-4311). Every 5 minutes the patrol
 * logs one CPU pressure calibration line to the deacon log.
 * PAN-6732: holding and shedding rows are `feed` rows that share one id for as
 * long as the condition lasts (an episode); the row that ends the episode
 * reuses the id as `timeline`. Every level row has a governor id, because the
 * feed keeps one governor slot that the newest governor row fills or empties:
 * the first row after a Deacon restart clears a condition this process forgot.
 * No frontend changes needed — activity.entry already renders in ActivityPanel.
 * PAN-7055: only the first shedding row of an episode asks for a desktop
 * notification. On entry to shedding the deacon log lines and the durable
 * record (`memory-pressure-record.ts`) start before anything that can stall on
 * a paging host, and while the level lasts one line a minute says what is
 * available and that Overdeck stopped nothing.
 */

import { MemoryPressureBand, MemoryVerdict, assessMemoryPressure, readGovernorPsiCalmConfig, readGovernorReserves, readGovernorWatchReserveBytes } from './memory-governor.js';
import { RuntimeCensus, getRuntimeCensus } from '../runtime-census.js';
import { createProcessOwnerLookup, memoryPressurePath, recordMemoryPressure, type MemoryPressureReading } from './memory-pressure-record.js';
import { emitActivityEntry, EmitActivityOptions } from '../activity-logger.js';
import { logDeaconEvent } from '../persistent-logger.js';
import { loadConfigSync } from '../config-yaml/load.js';
import { execFile } from 'child_process';
import { promisify } from 'util';
import { homedir, totalmem } from 'os';
import { resolve } from 'path';

export type MemoryFeedLevel = 'ok' | 'watch' | 'holding' | 'shedding';

/**
 * Pure: fold the governor's band and the WATCH reserve into one feed level.
 * The band already encodes SOFT/HARD hysteresis; WATCH only applies while the
 * governor is still admitting.
 */
export function memoryFeedLevel(
  band: MemoryPressureBand,
  availableBytes: number | null,
  watchBytes: number,
): MemoryFeedLevel {
  if (band === 'hard') return 'shedding';
  if (band === 'soft') return 'holding';
  return availableBytes !== null && availableBytes < watchBytes ? 'watch' : 'ok';
}

/**
 * Format bytes as human-readable GiB string, e.g., "7.2 GiB"
 */
function formatGib(bytes: number | null): string {
  if (bytes === null) return 'an unknown amount'; // PAN-7076
  const gib = bytes / (1024 ** 3);
  return `${gib.toFixed(1)} GiB`;
}

function formatPsi(value: number | null | undefined): string {
  return value == null ? 'unavailable (pressure stall data not readable)' : value.toFixed(2);
}

/**
 * PAN-4267/PAN-4311: what a hold actually affects. The governor's own verdict
 * gates nothing; the dispatch doors read CPU pressure directly (stateless
 * assessCpuPressure). The activity-feed text used to imply otherwise.
 */
const GOVERNOR_SCOPE = 'The governor itself only reports. CPU pressure adds a warning to a new lane launch and before an agent start, and — only when resources.governor_cpu_hold_dispatch is on — holds Flywheel-started agents. Lane launches, conversations, operator pan start, and dashboard Start are never refused for CPU pressure.';

const CALIBRATION_LOG_INTERVAL_MS = 5 * 60_000;
/** PAN-7055: how often a shedding level that persists logs that nothing was stopped. */
const NOTHING_SHED_LOG_INTERVAL_MS = 60_000;
/** PAN-7076: how often an unknown or failed available-memory reading is logged while it lasts. */
const UNKNOWN_MEMORY_LOG_INTERVAL_MS = 5 * 60_000;
/** Re-entering shedding inside one episode writes a new record only after this long. */
const RECORD_INTERVAL_MS = 5 * 60_000;
/** The feed row waits this long for the process census, then goes out without it. */
const CENSUS_WAIT_MS = 5_000;
/** The patrol waits this long for the record, which then finishes on its own. */
const RECORD_WAIT_MS = 30_000;

/** `promise`, or null when it has not settled within `ms`. */
async function settleWithin<T>(promise: Promise<T>, ms: number): Promise<T | null> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = new Promise<null>((done) => { timer = setTimeout(() => done(null), ms); });
  try {
    return await Promise.race([promise, timedOut]);
  } finally {
    clearTimeout(timer);
  }
}

export interface CpuRecoveryThresholds {
  psiAvg60: number;
  loadPerCore: number;
}

function readCpuRecoveryThresholds(): CpuRecoveryThresholds {
  const { resources } = loadConfigSync().config;
  return { psiAvg60: resources.governorCpuPsiRecoveryAvg60, loadPerCore: resources.governorCpuRecoveryLoadPerCore };
}

function formatCpuTrigger(trigger: NonNullable<MemoryVerdict['trigger']>, since: string): string {
  const reading = trigger.cpuReading ?? 0;
  const crossed = trigger.cpuSignal === 'psi-some-avg60'
    ? `CPU pressure (PSI some avg60) reached ${reading.toFixed(1)}%`
    : `load per core reached ${reading.toFixed(2)}`;
  return `The resource governor started holding at ${since} UTC because ${crossed}, at or above the ${trigger.cpuThreshold} hold threshold.`;
}

function formatCalibrationValue(value: number | null | undefined): string {
  return value == null ? 'n/a' : value.toFixed(2);
}

function formatTrigger(verdict: MemoryVerdict): string {
  const trigger = verdict.trigger;
  if (!trigger) {
    return verdict.band === 'hard'
      ? 'Memory critical: the governor entered shedding before trigger details were available.'
      : 'The memory governor started holding before trigger details were available.';
  }

  const since = new Date(trigger.at).toISOString().slice(11, 16);
  if (trigger.kind === 'cpu') return formatCpuTrigger(trigger, since);
  if (trigger.kind === 'soft-dip') {
    return `The memory governor started holding at ${since} UTC when available memory dipped to ${formatGib(trigger.readingBytes)}, under the ${formatGib(trigger.thresholdBytes)} soft reserve.`;
  }
  if (trigger.kind === 'hard') {
    return `The memory governor entered critical memory shedding at ${since} UTC when available memory fell to ${formatGib(trigger.readingBytes)}, under the ${formatGib(trigger.thresholdBytes)} hard reserve.`;
  }
  if (trigger.kind === 'mac-pressure-critical') {
    return `The memory governor entered critical memory shedding at ${since} UTC because macOS reported critical memory pressure with ${formatGib(trigger.readingBytes)} available.`;
  }
  if (trigger.kind === 'swap-psi') {
    return `The memory governor entered critical memory shedding at ${since} UTC when swap free fell to ${formatGib(trigger.readingBytes)}, under the ${formatGib(trigger.thresholdBytes)} swap runway threshold, while memory pressure stalls were active.`;
  }
  return `The memory governor started holding at ${since} UTC when swap free fell to ${formatGib(trigger.readingBytes)}, under the ${formatGib(trigger.thresholdBytes)} swap runway threshold, and memory pressure stall data was unavailable.`;
}

function formatCalmWindow(windowMs: number): string {
  const minutes = windowMs / 60_000;
  return Number.isInteger(minutes) ? `${minutes} minutes` : `${windowMs} ms`;
}

function formatSheddingExit(
  verdict: MemoryVerdict,
  hardBytes: number,
  recoveryBytes: number,
  psiCalmConfig: { windowMs: number },
): string {
  if (verdict.trigger?.kind === 'mac-pressure-critical') {
    return `Shedding ends when macOS memory pressure leaves critical and available memory is at or above the ${formatGib(hardBytes)} hard reserve. Automatic resume returns at the ${formatGib(recoveryBytes)} recovery reserve or once macOS memory pressure stays normal for ${formatCalmWindow(psiCalmConfig.windowMs)}.`;
  }
  if (verdict.trigger?.kind === 'swap-psi') {
    return `Shedding ends when live memory stalls clear or swap runway recovers. Automatic resume returns at the ${formatGib(recoveryBytes)} recovery reserve or through the PSI-calm condition.`;
  }
  return `Shedding ends when available memory reaches the ${formatGib(hardBytes)} hard reserve. Automatic resume returns at the ${formatGib(recoveryBytes)} recovery reserve or through the PSI-calm condition.`;
}

/**
 * Format a multi-line memory details string for activity entry.
 */
function buildMemoryDetails(
  verdict: MemoryVerdict,
  watchBytes: number,
  softBytes: number,
  hardBytes: number,
  recoveryBytes: number,
): string {
  const swap = verdict.swapFreeBytes == null || verdict.swapTotalBytes == null
    ? 'Swap: unavailable'
    : `Swap: ${formatGib(verdict.swapFreeBytes)} free of ${formatGib(verdict.swapTotalBytes)}`;
  // PAN-4267: macOS has no PSI — show its own kernel pressure level instead.
  const pressureLine = verdict.psiFullAvg10 == null && verdict.macPressureLevel != null
    ? `macOS memory pressure: ${verdict.macPressureLevel}`
    : `PSI some avg10: ${formatPsi(verdict.psiSomeAvg10)} | full avg10: ${formatPsi(verdict.psiFullAvg10)}`;
  return [
    `MemAvailable: ${formatGib(verdict.availableBytes)}`,
    `Watch reserve: ${formatGib(watchBytes)} | Soft: ${formatGib(softBytes)} | Hard: ${formatGib(hardBytes)} | Recovery: ${formatGib(recoveryBytes)}`,
    swap,
    pressureLine,
  ].join('\n');
}

export interface MemoryPressurePatrolDeps {
  assess: () => Promise<MemoryVerdict>;
  readWatchReserveBytes: () => number;
  readSoftReserveBytes: () => number;
  readHardReserveBytes: () => number;
  readRecoveryReserveBytes: () => number;
  readPsiCalmConfig: () => { readmitAvg10: number; windowMs: number };
  census: () => Promise<RuntimeCensus>;
  readNewKernelJournal: () => Promise<string>;
  emit: (entry: EmitActivityOptions) => void;
  /** PAN-4311: CPU recovery thresholds named in a CPU hold's message. */
  readCpuRecovery: () => CpuRecoveryThresholds;
  /** PAN-4311: clock and sink for the 5-minute CPU pressure calibration line. */
  now: () => number;
  logCalibration: (line: string) => void;
  /** PAN-7055: write the durable record of an entry to shedding. Never rejects. */
  recordPressure: (reading: MemoryPressureReading, census: Promise<RuntimeCensus | null>) => Promise<void>;
}

// Module-level state for transition-only emission: the level, plus the
// trigger kind while holding (PAN-4311 D13).
let lastKey: string | null = null;
let lastCalibrationLogMs: number | null = null;
let lastNothingShedLogMs: number | null = null;
let lastUnknownMemoryLogMs: number | null = null;

/** One line for a reading that gave nothing, at most every 5 minutes. */
function logUnknownMemory(nowMs: number, what: string): void {
  if (lastUnknownMemoryLogMs != null && nowMs - lastUnknownMemoryLogMs < UNKNOWN_MEMORY_LOG_INTERVAL_MS) return;
  lastUnknownMemoryLogMs = nowMs;
  logDeaconEvent(`[deacon] memory-pressure-patrol: ${what}; the memory level is unchanged and automatic resumes wait`);
}

/** PAN-6732 FR-9: the open memory or CPU condition and the activity id all its rows share. */
interface PressureEpisode {
  kind: 'memory' | 'cpu';
  id: string;
  /** PAN-7055: a shedding row of this episode already asked for a desktop notification. */
  notified: boolean;
  /** When this episode last wrote a memory-pressure record. */
  recordedAtMs: number | null;
}
let episode: PressureEpisode | null = null;

/** What the governor is acting on now; null when it holds nothing (`ok`, `watch`). */
function episodeKind(level: MemoryFeedLevel, verdict: MemoryVerdict): PressureEpisode['kind'] | null {
  if (level === 'shedding') return 'memory';
  if (level === 'holding') return verdict.trigger?.kind === 'cpu' ? 'cpu' : 'memory';
  return null;
}

function feedKey(level: MemoryFeedLevel, verdict: MemoryVerdict): string {
  return level === 'holding' ? `holding:${verdict.trigger?.kind ?? 'none'}` : level;
}

// Module-level state for OOM canary: disabled if journal reading fails
let oomCanaryDisabled = false;

export interface KernelJournalDeps {
  platform: NodeJS.Platform;
  /** Runs journalctl with these args and resolves its stdout. */
  runJournalctl: (args: string[]) => Promise<string>;
  warn: (line: string) => void;
}

/**
 * WI-4: Read new kernel journal entries via journalctl with cursor-file persistence.
 * On first call (cursor file absent), uses -n 0 to initialize and returns empty string.
 * Linux only (PAN-5170): macOS has no kernel journal and no journalctl, so off Linux
 * this returns '' without a stat, a spawn or a log line.
 * On ANY error, logs one line and disables the canary permanently.
 */
export async function readNewKernelJournal(deps: Partial<KernelJournalDeps> = {}): Promise<string> {
  const platform = deps.platform ?? process.platform;
  if (platform !== 'linux') return '';
  if (oomCanaryDisabled) return '';
  const warn = deps.warn ?? ((line: string) => console.warn(line));
  const runJournalctl = deps.runJournalctl ?? (async (args: string[]) =>
    (await promisify(execFile)('journalctl', args, { timeout: 10000 })).stdout);

  try {
    const overdeckHome = process.env.OVERDECK_HOME || resolve(homedir(), '.overdeck');
    const cursorFile = resolve(overdeckHome, 'oom-canary.cursor');

    // Check if cursor file exists to determine if we should use -n 0
    const fs = await import('fs/promises');
    let cursorExists = false;
    try {
      await fs.stat(cursorFile);
      cursorExists = true;
    } catch {
      // Cursor doesn't exist yet
    }

    const args = ['-k', '--cursor-file', cursorFile, '--no-pager', '-o', 'cat'];

    // On first run (no cursor), use -n 0 to initialize without replaying
    if (!cursorExists) {
      args.push('-n', '0');
    }

    return await runJournalctl(args);
  } catch (err) {
    const { code, message } = err as { code?: unknown; message?: unknown };
    warn(`[memory-pressure-patrol] OOM canary disabled: journalctl failed (${String(code ?? message ?? err)})`);
    oomCanaryDisabled = true;
    return '';
  }
}

/**
 * Patrol memory pressure once and emit a transition-only activity entry if the level changed.
 * Returns a human-readable list of actions taken (for deacon log).
 */
export async function patrolMemoryPressure(deps: Partial<MemoryPressurePatrolDeps> = {}): Promise<string[]> {
  // Fill in defaults
  const d: MemoryPressurePatrolDeps = {
    assess: deps.assess || (() => assessMemoryPressure()),
    readWatchReserveBytes: deps.readWatchReserveBytes || (() => readGovernorWatchReserveBytes()),
    readSoftReserveBytes: deps.readSoftReserveBytes || (() => readGovernorReserves().softBytes),
    readHardReserveBytes: deps.readHardReserveBytes || (() => readGovernorReserves().hardBytes),
    readRecoveryReserveBytes: deps.readRecoveryReserveBytes || (() => readGovernorReserves().recoveryBytes),
    readPsiCalmConfig: deps.readPsiCalmConfig || (() => readGovernorPsiCalmConfig()),
    census: deps.census || (() => getRuntimeCensus()),
    readNewKernelJournal: deps.readNewKernelJournal || (() => readNewKernelJournal()),
    emit: deps.emit || emitActivityEntry,
    readCpuRecovery: deps.readCpuRecovery || readCpuRecoveryThresholds,
    now: deps.now || Date.now,
    logCalibration: deps.logCalibration || logDeaconEvent,
    recordPressure: deps.recordPressure || recordMemoryPressure,
  };

  // PAN-8335: a reading that throws writes one line, not a stack on every patrol.
  let verdict: MemoryVerdict;
  try {
    verdict = await d.assess();
  } catch (error) {
    const message = (error instanceof Error ? error.message : String(error)).replace(/[\r\n]+/g, ' ');
    logUnknownMemory(d.now(), `available memory could not be read (${message})`);
    return [];
  }
  const watchBytes = d.readWatchReserveBytes();
  const softBytes = d.readSoftReserveBytes();
  const hardBytes = d.readHardReserveBytes();
  const recoveryBytes = d.readRecoveryReserveBytes();
  const psiCalmConfig = d.readPsiCalmConfig();
  const actions: string[] = [];

  // PAN-4311 FR-13: a durable CPU pressure sample every 5 minutes, so the PSI
  // hold threshold can be calibrated from the deacon log.
  const nowMs = d.now();
  if (lastCalibrationLogMs == null || nowMs - lastCalibrationLogMs >= CALIBRATION_LOG_INTERVAL_MS) {
    lastCalibrationLogMs = nowMs;
    d.logCalibration(
      `[deacon] cpu-pressure sample psi_some_avg10=${formatCalibrationValue(verdict.psiCpuSomeAvg10)} `
      + `psi_some_avg60=${formatCalibrationValue(verdict.psiCpuSomeAvg60)} `
      + `load_per_core=${formatCalibrationValue(verdict.loadPerCore)}`,
    );
  }

  // PAN-7076: an unknown reading changes no level, so it neither raises nor clears a
  // row. Only macOS's own critical level is news without a reading.
  if (verdict.availableBytes === null && verdict.trigger?.kind !== 'mac-pressure-critical') {
    logUnknownMemory(nowMs, 'available memory is unknown (the system gave no usable reading)');
    return actions;
  }
  if (verdict.availableBytes !== null) lastUnknownMemoryLogMs = null;

  const level = memoryFeedLevel(verdict.band, verdict.availableBytes, watchBytes);
  const key = feedKey(level, verdict);
  const previousKey = lastKey;
  lastKey = key;

  // PAN-6732: keep the open episode, or end it and start the one that replaces it.
  const ended = episode;
  const kind = episodeKind(level, verdict);
  if (kind !== episode?.kind) {
    episode = kind
      ? { kind, id: `${kind}-governor:${new Date(nowMs).toISOString()}`, notified: false, recordedAtMs: null }
      : null;
  }

  let censusRead: Promise<RuntimeCensus | null> | null = null;
  const readCensus = (): Promise<RuntimeCensus | null> => (censusRead ??= d.census().catch(() => null));
  let recording: Promise<void> | null = null;
  // WI-4: Read new kernel journal entries (runs even if level unchanged)
  const readJournal = (): Promise<string> => d.readNewKernelJournal();
  let journalRead: Promise<string> | null = null;

  // PAN-7055: the log lines and the record's first write come before the journal and census
  // reads. The census waits for the journal, so their child processes never overlap.
  if (level === 'shedding') {
    if (key !== previousKey) {
      const action = `memory-pressure-patrol: shedding-level (${formatGib(verdict.availableBytes)} available)`;
      actions.push(action);
      logDeaconEvent(`[deacon] ${action}`);
      if (episode && (episode.recordedAtMs == null || nowMs - episode.recordedAtMs >= RECORD_INTERVAL_MS)) {
        episode.recordedAtMs = nowMs;
        journalRead = Promise.resolve().then(readJournal);
        recording = d.recordPressure({
          at: new Date(nowMs).toISOString(),
          availableBytes: verdict.availableBytes,
          totalBytes: totalmem(),
          swapFreeBytes: verdict.swapFreeBytes ?? null,
          swapTotalBytes: verdict.swapTotalBytes ?? null,
          trigger: verdict.trigger?.kind ?? null,
        }, journalRead.then(readCensus, readCensus));
      }
    }
    if (lastNothingShedLogMs == null || nowMs - lastNothingShedLogMs >= NOTHING_SHED_LOG_INTERVAL_MS) {
      lastNothingShedLogMs = nowMs;
      logDeaconEvent(`[deacon] memory-pressure-patrol: shed nothing (${formatGib(verdict.availableBytes)} available; automatic shedding is not wired)`);
    }
  } else {
    lastNothingShedLogMs = null;
  }

  const journalText = await (journalRead ?? readJournal());
  const oomKills = parseOomKills(journalText);

  // Emit OOM kills with backpressure: aggregate burst into one event per level
  // to avoid unbounded durable writes when the machine is memory-constrained
  if (oomKills.length > 0) {
    const overdeckKills = oomKills.filter((k) => k.inOverdeckTree);
    const hostKills = oomKills.filter((k) => !k.inOverdeckTree);

    // Emit Overdeck-tree kills as error
    if (overdeckKills.length > 0) {
      const plural = overdeckKills.length === 1 ? '' : 's';
      const message =
        overdeckKills.length === 1
          ? `Kernel OOM: Killed process ${overdeckKills[0].pid} (${overdeckKills[0].comm}), ${formatGib(overdeckKills[0].rssBytes)} RSS in Overdeck tmux-server`
          : `Kernel OOM: Killed ${overdeckKills.length} process${plural} in Overdeck tmux-server (${overdeckKills.map((k) => `${k.pid}/${k.comm}`).join(', ')})`;

      const details = overdeckKills
        .map((k) => `  PID ${k.pid} (${k.comm}): ${formatGib(k.rssBytes)} RSS | Cgroup: ${k.cgroup || '(unknown)'}`)
        .join('\n');

      d.emit({
        level: 'error',
        audience: 'feed',
        source: 'cloister',
        link: '/resources',
        message,
        details: `OOM kills in Overdeck tree:\n${details}\n\n${buildMemoryDetails(verdict, watchBytes, softBytes, hardBytes, recoveryBytes)}`,
        desktop: true,
      });

      const action = `memory-pressure-patrol: oom-kills (${overdeckKills.length} in Overdeck tree)`;
      actions.push(action);
      logDeaconEvent(`[deacon] ${action}`);
    }

    // Emit host kills as warn (less urgent)
    if (hostKills.length > 0) {
      const plural = hostKills.length === 1 ? '' : 's';
      const message =
        hostKills.length === 1
          ? `Kernel OOM: Killed process ${hostKills[0].pid} (${hostKills[0].comm}), ${formatGib(hostKills[0].rssBytes)} RSS outside Overdeck`
          : `Kernel OOM: Killed ${hostKills.length} process${plural} outside Overdeck (${hostKills.map((k) => `${k.pid}/${k.comm}`).join(', ')})`;

      const details = hostKills
        .map((k) => `  PID ${k.pid} (${k.comm}): ${formatGib(k.rssBytes)} RSS | Cgroup: ${k.cgroup || '(unknown)'}`)
        .join('\n');

      d.emit({
        level: 'warn',
        audience: 'diagnostic',
        source: 'cloister',
        link: '/resources',
        message,
        details: `OOM kills outside Overdeck:\n${details}\n\n${buildMemoryDetails(verdict, watchBytes, softBytes, hardBytes, recoveryBytes)}`,
        desktop: false,
      });

      const action = `memory-pressure-patrol: oom-kills (${hostKills.length} outside Overdeck)`;
      actions.push(action);
      logDeaconEvent(`[deacon] ${action}`);
    }
  }

  // Transition-only: if level hasn't changed, emit nothing for level transition
  if (key === previousKey) {
    return oomKills.length > 0 ? actions : [];
  }

  const released: Pick<EmitActivityOptions, 'id' | 'audience'> = ended
    ? { id: ended.id, audience: 'timeline' }
    : { id: `memory-governor:${new Date(nowMs).toISOString()}`, audience: 'diagnostic' };
  const held: Pick<EmitActivityOptions, 'id' | 'audience'> = { id: episode?.id, audience: 'feed' };

  // Fetch the runtime census for top-consumer attribution
  const census = await settleWithin(readCensus(), CENSUS_WAIT_MS);

  // Build details with the base reserves and top consumers
  let details = buildMemoryDetails(
    verdict,
    watchBytes,
    softBytes,
    hardBytes,
    recoveryBytes,
  );

  // WI-3: Append top memory consumers to details
  if (!census?.processAvailable) {
    details += '\n\nTop memory consumers: unavailable (process census could not be read)';
  } else {
    const topConsumers = topMemoryConsumers(census, 5);
    if (topConsumers.length > 0) {
      const consumerLines = topConsumers.map(
        (c) =>
          `  ${formatGib(c.rssBytes)} | pid ${c.pid} (${c.comm}) in session ${c.sessionName || '(host)'}`,
      );
      details += '\n\nTop memory consumers:\n' + consumerLines.join('\n');
    }
  }

  // Build the activity entry based on level
  if (level === 'watch') {
    const message =
      `Memory is getting tight — ${formatGib(verdict.availableBytes)} available, below the ${formatGib(watchBytes)} watch reserve. ` +
      (ended
        ? `The governor has released its hold; it holds again if available memory falls below the ${formatGib(softBytes)} soft reserve.`
        : `The governor is not holding anything yet; it starts holding if available memory falls below the ${formatGib(softBytes)} soft reserve.`);

    d.emit({
      ...released,
      level: 'warn',
      source: 'cloister',
      link: '/resources',
      message,
      details,
      desktop: false,
    });

    const action = `memory-pressure-patrol: watch-level (${formatGib(verdict.availableBytes)} available)`;
    actions.push(action);
    logDeaconEvent(`[deacon] ${action}`);
  } else if (level === 'holding' && verdict.trigger?.kind === 'cpu') {
    const cpuRecovery = d.readCpuRecovery();
    const recovery = verdict.trigger.cpuSignal === 'psi-some-avg60'
      ? `${cpuRecovery.psiAvg60}% (PSI some avg60)`
      : `${cpuRecovery.loadPerCore} load per core`;
    const message =
      `${formatTrigger(verdict)} Holding clears when CPU pressure falls below the ${recovery} recovery threshold. ` +
      `Nothing has been stopped or killed. ${GOVERNOR_SCOPE}`;

    d.emit({
      ...held,
      level: 'warn',
      source: 'cloister',
      link: '/resources',
      message,
      details,
      desktop: false,
    });

    const action = `memory-pressure-patrol: cpu-hold (${verdict.trigger.cpuSignal} ${verdict.trigger.cpuReading})`;
    actions.push(action);
    logDeaconEvent(`[deacon] ${action}`);
  } else if (level === 'holding') {
    const calmClause = verdict.macPressureLevel != null
      ? `macOS memory pressure stays normal for ${formatCalmWindow(psiCalmConfig.windowMs)}`
      : `memory pressure stalls (PSI full avg10) stay below ${psiCalmConfig.readmitAvg10} for ${formatCalmWindow(psiCalmConfig.windowMs)}`;
    const message =
      `${formatTrigger(verdict)} ${formatGib(verdict.availableBytes)} is available now. ` +
      `Automatic resume returns at the ${formatGib(recoveryBytes)} recovery reserve, or at the ${formatGib(softBytes)} soft reserve once ${calmClause}. ` +
      `Nothing has been stopped or killed. ${GOVERNOR_SCOPE}`;

    d.emit({
      ...held,
      level: 'warn',
      source: 'cloister',
      link: '/resources',
      message,
      details,
      desktop: false,
    });

    const action = `memory-pressure-patrol: admission-hold (${formatGib(verdict.availableBytes)} available)`;
    actions.push(action);
    logDeaconEvent(`[deacon] ${action}`);
  } else if (level === 'shedding') {
    // PAN-7055: a desktop notification shows only the start of this text.
    const message =
      `Memory is critical on this host: ${formatGib(verdict.availableBytes)} is available now. ` +
      `Overdeck stopped nothing, and automatic shedding is not wired, so free memory on this host now. ` +
      `${formatTrigger(verdict)} ` +
      `${formatSheddingExit(verdict, hardBytes, recoveryBytes, psiCalmConfig)} ${GOVERNOR_SCOPE}`;

    d.emit({
      ...held,
      needsYou: true,
      level: 'error',
      source: 'cloister',
      link: '/resources',
      message,
      details: `${details}\n\nMemory record: ${memoryPressurePath()}`,
      desktop: episode?.notified !== true,
    });
    if (episode) episode.notified = true;
  } else if (level === 'ok') {
    const message = previousKey === 'holding:cpu'
      ? `CPU pressure cleared — the governor has released its hold. ${formatGib(verdict.availableBytes)} of memory is available.`
      : `Memory pressure cleared — ${formatGib(verdict.availableBytes)} available, at or above the ${formatGib(watchBytes)} watch reserve. ` +
        `The governor has released its hold.`;

    d.emit({
      ...released,
      level: 'info',
      source: 'cloister',
      link: '/resources',
      message,
      details,
      desktop: false,
    });

    const action = `memory-pressure-patrol: recovered (${formatGib(verdict.availableBytes)} available)`;
    actions.push(action);
    logDeaconEvent(`[deacon] ${action}`);
  }

  if (recording) await settleWithin(recording, RECORD_WAIT_MS);
  return actions;
}

/**
 * Test-only: reset the module-level state between test cases.
 */
export function __resetMemoryPressurePatrolState(): void {
  lastKey = null;
  lastCalibrationLogMs = null;
  lastNothingShedLogMs = null;
  lastUnknownMemoryLogMs = null;
  episode = null;
  oomCanaryDisabled = false;
}

/**
 * WI-3: Top consumer attribution
 */
export interface TopConsumer {
  pid: number;
  rssBytes: number;
  comm: string;
  sessionName: string | null;
}

/**
 * Pure: the N largest-RSS processes in the census, each attributed to its tmux
 * session or, on Herdr, its agent or conversation id.
 */
export function topMemoryConsumers(census: RuntimeCensus, limit: number): TopConsumer[] {
  if (!census.processAvailable) return [];

  const ownerOf = createProcessOwnerLookup(census);
  const topProcs = [...census.processesByPid.values()]
    .sort((a, b) => b.rssBytes - a.rssBytes)
    .slice(0, limit);

  return topProcs.map((proc) => ({
    pid: proc.pid,
    rssBytes: proc.rssBytes,
    comm: proc.comm,
    sessionName: ownerOf(proc.pid),
  }));
}

/**
 * WI-4: OOM kill detection
 */
export interface OomKillRecord {
  pid: number;
  comm: string;
  rssBytes: number;
  cgroup: string | null;
  inOverdeckTree: boolean;
}

const OOM_OVERDECK_TREE_REGEX = /overdeck-tmux-server\.service|overdeck-/;

export function parseOomKills(journalText: string): OomKillRecord[] {
  const kills = new Map<number, OomKillRecord>();

  const oomkillPattern = /task_memcg=(\S+?),task=([^,]+),pid=(\d+)/g;
  let match;
  while ((match = oomkillPattern.exec(journalText)) !== null) {
    const [_, cgroup, comm, pidStr] = match;
    const pid = parseInt(pidStr, 10);
    kills.set(pid, {
      pid,
      comm,
      rssBytes: 0,
      cgroup,
      inOverdeckTree: OOM_OVERDECK_TREE_REGEX.test(cgroup),
    });
  }

  const victimPattern = /Out of memory: Killed process (\d+) \(([^)]+)\)(.*?)$/gm;
  while ((match = victimPattern.exec(journalText)) !== null) {
    const [_, pidStr, comm, tail] = match;
    const pid = parseInt(pidStr, 10);

    let rssBytes = 0;
    const rssPattern = /(?:anon|file|shmem)-rss:(\d+)kB/g;
    let rssMatch;
    while ((rssMatch = rssPattern.exec(tail)) !== null) {
      rssBytes += parseInt(rssMatch[1], 10) * 1024;
    }

    if (kills.has(pid)) {
      kills.get(pid)!.rssBytes = rssBytes;
    } else {
      kills.set(pid, {
        pid,
        comm,
        rssBytes,
        cgroup: null,
        inOverdeckTree: false,
      });
    }
  }

  return Array.from(kills.values());
}
