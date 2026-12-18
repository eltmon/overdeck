/**
 * The dashboard run marker (PAN-5803, WI-2; D-1, D-2, D-3, D-4).
 *
 * `<OVERDECK_HOME>/dashboard-run.json` records one primary dashboard run: its
 * pid, start time, the host boot time it ran under, the last time it was alive
 * (a 60 s heartbeat) and a clean-exit time stamped first thing in the signal
 * handler. The next primary boot reads the marker the last run left and
 * classifies how that run ended (`classifyPreviousRun`). An unclean verdict
 * (`host-rebooted`, `no-clean-exit`) seeds the restart-recovery offer with the
 * sessions active just before the end.
 *
 * Only the primary dashboard calls `startDashboardRunMarker`; peer dashboards
 * never do, so `stampDashboardRunCleanExit` is a no-op in them. The heartbeat
 * stops for good once the file names a newer dashboard (D-3).
 *
 * The stamp also records `cleanExitCause` (PAN-6465): `operator` when
 * `<OVERDECK_HOME>/dashboard-stop-intent.json` covers this run (a stop door
 * SIGTERMed it), `signal` otherwise, such as an OS shutdown. It is read
 * synchronously at stamp time, like the marker itself.
 *
 * Writes are a per-process temp file, then a rename, like the shutdown record.
 *
 * The clean stamp is synchronous on purpose. Effect's `NodeRuntime.runMain`
 * also listens for SIGTERM/SIGINT: it interrupts the main fiber and its
 * teardown calls `process.exit` a few ticks later, before any awaited file
 * write in the signal handler can land. A synchronous stamp, called first in
 * the handler, finishes inside the same signal emit.
 *
 * `startDashboardRunMarker` also registers its own SIGTERM/SIGINT/SIGHUP
 * listeners that stamp, because main.ts registers its signal handler only after
 * the rest of the boot: a stop during boot would otherwise leave no stamp. A
 * listener disables Node's default exit for that signal, so when the stamp's
 * listener finds no other listener left it re-raises the signal. The stamp is
 * idempotent; main.ts still calls it first in its own handler.
 */
import { readFileSync, renameSync, writeFileSync } from 'node:fs';
import { uptime } from 'node:os';
import { readFile, rename, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { getOverdeckHome } from '../../../../lib/paths.js';
import { dashboardStopIntentPath, parseDashboardStopIntent, stopIntentCoversRun } from '../../../../lib/dashboard-stop-intent.js';

export const RUN_MARKER_HEARTBEAT_MS = 60_000;
/** Host boot times closer than this are the same boot (uptime rounding, clock steps). */
export const HOST_BOOT_TOLERANCE_MS = 5 * 60_000;
/** A clean stamp this close before a new host boot means the OS shutdown stopped the run. */
export const CLEAN_EXIT_REBOOT_GAP_MS = 10 * 60_000;
/** A run without a clean stamp died at most one heartbeat after its last `aliveAt`. */
export const ACTIVITY_SLACK_MS = RUN_MARKER_HEARTBEAT_MS + 30_000;

/** Why the run ended (PAN-6465). */
export type CleanExitCause = 'operator' | 'signal';

export interface DashboardRunMarker {
  version: 1;
  pid: number;
  startedAt: string;
  hostBootAt: string;
  aliveAt: string;
  cleanExitAt: string | null;
  /** Absent on markers written before PAN-6465, and before a stamp. */
  cleanExitCause?: CleanExitCause;
}

export type PreviousRunVerdict =
  | { unclean: false; reason: 'no-marker' | 'clean-exit' }
  | { unclean: true; reason: 'host-rebooted' | 'no-clean-exit'; endedAtMs: number; windowEndMs: number };

export interface RunMarkerDeps {
  now: () => number;
  hostBootMs: () => number;
  pid: number;
  path: () => string;
  readFile: (path: string) => Promise<string>;
  writeFileAtomic: (path: string, content: string) => Promise<void>;
  /** The clean stamp's synchronous reads and writes (see the header). */
  readFileSync: (path: string) => string;
  writeFileAtomicSync: (path: string, content: string) => void;
  setInterval: (fn: () => void, ms: number) => unknown;
  clearInterval: (handle: unknown) => void;
  /** Register a one-shot stop-signal listener; returns its removal. Tests pass a no-op. */
  onStopSignal: (signal: NodeJS.Signals, listener: () => void) => () => void;
  /** The stop-intent file's path (PAN-6465); read with the stamp's own `readFileSync`. */
  stopIntentPath: () => string;
}

const STOP_SIGNALS: readonly NodeJS.Signals[] = ['SIGTERM', 'SIGINT', 'SIGHUP'];

function onStopSignal(signal: NodeJS.Signals, listener: () => void): () => void {
  const handler = () => {
    listener();
    // `once` has removed this listener: with none left, Node's default exit applies again.
    if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
  };
  process.once(signal, handler);
  return () => process.off(signal, handler);
}

export function dashboardRunMarkerPath(): string {
  return join(getOverdeckHome(), 'dashboard-run.json');
}

/** Host boot time, the formula `flywheel-watchdog.ts` uses (works on macOS too). */
export function currentHostBootMs(): number {
  return Date.now() - Math.round(uptime() * 1000);
}

async function writeFileAtomic(path: string, content: string): Promise<void> {
  const tmp = `${path}.${process.pid}.tmp`;
  await writeFile(tmp, content, 'utf8');
  await rename(tmp, path);
}

function writeFileAtomicSync(path: string, content: string): void {
  const tmp = `${path}.${process.pid}.stamp.tmp`;
  writeFileSync(tmp, content, 'utf8');
  renameSync(tmp, path);
}

const defaultDeps: RunMarkerDeps = {
  now: () => Date.now(),
  hostBootMs: currentHostBootMs,
  pid: process.pid,
  path: dashboardRunMarkerPath,
  readFile: (path) => readFile(path, 'utf8'),
  writeFileAtomic,
  readFileSync: (path) => readFileSync(path, 'utf8'),
  writeFileAtomicSync,
  setInterval: (fn, ms) => {
    const handle = setInterval(fn, ms);
    handle.unref();
    return handle;
  },
  clearInterval: (handle) => clearInterval(handle as ReturnType<typeof setInterval>),
  onStopSignal,
  stopIntentPath: dashboardStopIntentPath,
};

function isIsoTime(value: unknown): value is string {
  return typeof value === 'string' && Number.isFinite(Date.parse(value));
}

/** The marker, or null when the text is not a valid version-1 marker. */
export function parseRunMarker(text: string): DashboardRunMarker | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object') return null;
  const m = parsed as Record<string, unknown>;
  if (m['version'] !== 1 || typeof m['pid'] !== 'number') return null;
  if (!isIsoTime(m['startedAt']) || !isIsoTime(m['hostBootAt']) || !isIsoTime(m['aliveAt'])) return null;
  const cleanExitAt = m['cleanExitAt'];
  if (cleanExitAt !== null && !isIsoTime(cleanExitAt)) return null;
  const result: DashboardRunMarker = {
    version: 1,
    pid: m['pid'],
    startedAt: m['startedAt'],
    hostBootAt: m['hostBootAt'],
    aliveAt: m['aliveAt'],
    cleanExitAt,
  };
  const cause = m['cleanExitCause'];
  if (cleanExitAt !== null && (cause === 'operator' || cause === 'signal')) result.cleanExitCause = cause;
  return result;
}

/**
 * How the previous run ended (D-1), and the activity window end (D-4). Pure.
 *
 * - No marker → `no-marker` (also the first boot after upgrading).
 * - The host rebooted since the marker: no clean stamp, or a clean stamp at most
 *   10 min before the new boot → `host-rebooted`; an older stamp with cause
 *   `signal` (an OS shutdown, then a machine that stayed down) → `host-rebooted`,
 *   window ending `ACTIVITY_SLACK_MS` after the stamp; an older `operator` or
 *   legacy stamp → `clean-exit` (a deliberate stop long before the reboot).
 * - Same host boot: a clean stamp → `clean-exit` (`pan reload`, `pan down`);
 *   none → `no-clean-exit` (SIGKILL or crash).
 *
 * `endedAtMs` is the clean stamp when set, else `aliveAt`. `windowEndMs` is
 * `aliveAt + ACTIVITY_SLACK_MS` without a clean stamp, and the new host boot time
 * for a reboot that followed a clean stamp (sessions ran until the OS went down).
 */
export function classifyPreviousRun(previous: DashboardRunMarker | null, hostBootMs: number): PreviousRunVerdict {
  if (!previous) return { unclean: false, reason: 'no-marker' };
  const previousBootMs = Date.parse(previous.hostBootAt);
  const aliveMs = Date.parse(previous.aliveAt);
  const cleanMs = previous.cleanExitAt === null ? null : Date.parse(previous.cleanExitAt);
  const rebooted = Math.abs(hostBootMs - previousBootMs) > HOST_BOOT_TOLERANCE_MS;
  if (rebooted) {
    if (cleanMs === null) {
      return { unclean: true, reason: 'host-rebooted', endedAtMs: aliveMs, windowEndMs: aliveMs + ACTIVITY_SLACK_MS };
    }
    if (hostBootMs - cleanMs <= CLEAN_EXIT_REBOOT_GAP_MS) {
      return { unclean: true, reason: 'host-rebooted', endedAtMs: cleanMs, windowEndMs: hostBootMs };
    }
    // PAN-6465: a stop signal no Overdeck door sent (an OS shutdown) ended the run; the
    // machine then stayed frozen or off. Offer the sessions active at the stamp.
    if (previous.cleanExitCause === 'signal') {
      return { unclean: true, reason: 'host-rebooted', endedAtMs: cleanMs, windowEndMs: cleanMs + ACTIVITY_SLACK_MS };
    }
    return { unclean: false, reason: 'clean-exit' };
  }
  if (cleanMs !== null) return { unclean: false, reason: 'clean-exit' };
  return { unclean: true, reason: 'no-clean-exit', endedAtMs: aliveMs, windowEndMs: aliveMs + ACTIVITY_SLACK_MS };
}

// The marker this process wrote, the deps it used and its heartbeat. Writes are
// serialized through `chain` so a heartbeat in flight never lands after the
// clean stamp.
let ownedMarker: DashboardRunMarker | null = null;
let activeDeps: RunMarkerDeps = defaultDeps;
let heartbeat: unknown = null;
let stopped = false;
let chain: Promise<void> = Promise.resolve();
let removeSignalListeners: Array<() => void> = [];

function enqueue(step: () => Promise<void>): Promise<void> {
  const next = chain.then(step, step);
  chain = next.catch(() => undefined);
  return next;
}

async function readMarker(deps: RunMarkerDeps): Promise<DashboardRunMarker | null> {
  try {
    return parseRunMarker(await deps.readFile(deps.path()));
  } catch {
    return null;
  }
}

function serialize(marker: DashboardRunMarker): string {
  return `${JSON.stringify(marker, null, 2)}\n`;
}

function stopHeartbeat(): void {
  stopped = true;
  if (heartbeat !== null) {
    activeDeps.clearInterval(heartbeat);
    heartbeat = null;
  }
}

/** `operator` when a stop door's intent covers this run (PAN-6465), else `signal`. Never throws. */
function readCleanExitCause(deps: RunMarkerDeps, startedAtMs: number, nowMs: number): CleanExitCause {
  try {
    const intent = parseDashboardStopIntent(deps.readFileSync(deps.stopIntentPath()));
    return stopIntentCoversRun(intent, { startedAtMs, nowMs }) ? 'operator' : 'signal';
  } catch {
    return 'signal';
  }
}

/** True when the file names a different dashboard that started after ours (D-3). */
function supersededBy(onDisk: DashboardRunMarker | null, owned: DashboardRunMarker): boolean {
  if (!onDisk || onDisk.pid === owned.pid) return false;
  return Date.parse(onDisk.startedAt) > Date.parse(owned.startedAt);
}

async function beat(): Promise<void> {
  const deps = activeDeps;
  const owned = ownedMarker;
  if (stopped || !owned) return;
  const onDisk = await readMarker(deps);
  if (stopped) return;
  if (supersededBy(onDisk, owned)) {
    console.warn(`[run-marker] a newer dashboard (pid ${onDisk?.pid}) owns ${deps.path()}; heartbeat stopped`);
    stopHeartbeat();
    return;
  }
  const next: DashboardRunMarker = { ...owned, aliveAt: new Date(deps.now()).toISOString() };
  await deps.writeFileAtomic(deps.path(), serialize(next));
  if (stopped) {
    // The stamp ran while this write was in flight, and the write may have
    // landed after it: write the stamped marker again.
    const stamped = ownedMarker;
    if (stamped?.cleanExitAt) {
      try {
        deps.writeFileAtomicSync(deps.path(), serialize(stamped));
      } catch {
        // The stamp itself was written; nothing better to do here.
      }
    }
    return;
  }
  ownedMarker = next;
}

/**
 * Read and classify the previous run's marker, write this run's marker
 * (`cleanExitAt: null`), start the heartbeat, and return the verdict.
 * A write failure is logged; the verdict is still returned.
 */
export async function startDashboardRunMarker(overrides: Partial<RunMarkerDeps> = {}): Promise<PreviousRunVerdict> {
  const deps: RunMarkerDeps = { ...defaultDeps, ...overrides };
  stopHeartbeat();
  for (const remove of removeSignalListeners) remove();
  removeSignalListeners = [];
  activeDeps = deps;
  stopped = false;
  const hostBootMs = deps.hostBootMs();
  const verdict = classifyPreviousRun(await readMarker(deps), hostBootMs);
  const nowIso = new Date(deps.now()).toISOString();
  const marker: DashboardRunMarker = {
    version: 1,
    pid: deps.pid,
    startedAt: nowIso,
    hostBootAt: new Date(hostBootMs).toISOString(),
    aliveAt: nowIso,
    cleanExitAt: null,
  };
  ownedMarker = marker;
  try {
    await enqueue(() => deps.writeFileAtomic(deps.path(), serialize(marker)));
  } catch (error) {
    console.warn(`[run-marker] could not write ${deps.path()}: ${error instanceof Error ? error.message : String(error)}`);
  }
  for (const signal of STOP_SIGNALS) removeSignalListeners.push(deps.onStopSignal(signal, stampDashboardRunCleanExit));
  if (!stopped) {
    heartbeat = deps.setInterval(() => {
      void enqueue(beat).catch((error: unknown) => {
        console.warn(`[run-marker] heartbeat failed: ${error instanceof Error ? error.message : String(error)}`);
      });
    }, RUN_MARKER_HEARTBEAT_MS);
  }
  return verdict;
}

/**
 * Stamp `cleanExitAt` on this run's marker (D-2). A no-op unless this process
 * called `startDashboardRunMarker`. Stops the heartbeat, re-reads the file and
 * writes only when it still names this run. Synchronous (see the header), so a
 * heartbeat write cannot interleave with it in this thread. Never throws.
 */
export function stampDashboardRunCleanExit(): void {
  const owned = ownedMarker;
  if (!owned || owned.cleanExitAt) return;
  const deps = activeDeps;
  stopHeartbeat();
  try {
    let onDisk: DashboardRunMarker | null = null;
    try {
      onDisk = parseRunMarker(deps.readFileSync(deps.path()));
    } catch {
      onDisk = null;
    }
    if (!onDisk || onDisk.pid !== owned.pid || onDisk.startedAt !== owned.startedAt) return;
    const nowMs = deps.now();
    const stamped: DashboardRunMarker = {
      ...onDisk,
      cleanExitAt: new Date(nowMs).toISOString(),
      cleanExitCause: readCleanExitCause(deps, Date.parse(owned.startedAt), nowMs),
    };
    deps.writeFileAtomicSync(deps.path(), serialize(stamped));
    ownedMarker = stamped;
  } catch (error) {
    console.warn(`[run-marker] could not stamp clean exit: ${error instanceof Error ? error.message : String(error)}`);
  }
}

export function _resetRunMarkerForTests(): void {
  stopHeartbeat();
  for (const remove of removeSignalListeners) remove();
  removeSignalListeners = [];
  ownedMarker = null;
  activeDeps = defaultDeps;
  stopped = false;
  chain = Promise.resolve();
}
