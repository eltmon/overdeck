import { readFileSync } from 'node:fs';
import { mkdir, rename, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { assessCpuPressure, type CpuPressureVerdict } from '../lib/cloister/cpu-pressure.js';
import { acquireRestartLock, readRestartLockHolder } from '../lib/restart-lock.js';
import { writeRestartStatus } from '../lib/restart-status.js';
import { getOverdeckHome } from '../lib/paths.js';
import { pidsOnPort } from '../lib/platform-lifecycle.js';
import { evictPortHolders, type PortEvictionResult } from './port-eviction.js';

export interface SupervisorWatchdogConfig {
  enabled: boolean;
  dashboardApiPort: number;
  expectedIdentity?: {
    repoRoot: string;
    mode: 'primary' | 'peer';
  };
  pollMs: number;
  failThreshold: number;
  /** Restart threshold for timeout-only failure streaks. A timeout means the
   *  server accepted the probe but couldn't answer in time — busy/starved, not
   *  dead. Restarting a busy server kills in-flight pipeline work (verification
   *  gates, review convoys), so these streaks get a much longer leash than
   *  hard failures (connection refused / non-OK status). */
  busyFailThreshold: number;
  /** PAN-5974: while host CPU is saturated, a timeout streak that reached
   *  busyFailThreshold restarts only once it has lasted this long. A restart
   *  cannot fix host contention, and the new server's boot work adds to it. */
  starvedMaxMs: number;
  maxRestarts: number;
  windowMs: number;
  requestTimeoutMs: number;
  bootGraceMs: number;
  /** PAN-3522: the longest grace a restarted successor gets before a timeout
   *  streak may restart it again. Each timeout restart without sustained
   *  health in between doubles the grace, from bootGraceMs up to this cap. */
  backoffCapMs: number;
}

export interface SupervisorWatchdogStatus {
  healthy: boolean;
  lastCheck: string | null;
  consecutiveFailures: number;
  consecutiveHardFailures: number;
  restartAttempts: string[];
  gaveUp: boolean;
  lastError: string | null;
  restartInProgress: boolean;
  restartBlockedReason: string | null;
  restartBlockedUntil: string | null;
}

export type SpawnRestartResult = { pid: number | null; error: string | null; done?: Promise<void> };
export type SpawnRestart = (options?: {
  restartLockHeld?: boolean;
}) => SpawnRestartResult | Promise<SpawnRestartResult>;
export type LogFn = (msg: string) => void | Promise<void>;

type FetchResponse = {
  ok: boolean;
  status: number;
  statusText: string;
  json?: () => Promise<unknown>;
};
type FetchFn = (input: string, init: { signal: AbortSignal }) => Promise<FetchResponse>;

interface SupervisorWatchdogDeps {
  config: SupervisorWatchdogConfig;
  spawnRestart: SpawnRestart;
  log: LogFn;
  fetchFn?: FetchFn;
  now?: () => number;
  setIntervalFn?: typeof setInterval;
  clearIntervalFn?: typeof clearInterval;
  evictPortHoldersFn?: (port: number) => Promise<PortEvictionResult>;
  assessCpuPressureFn?: () => Promise<CpuPressureVerdict>;
  /** PID(s) listening on a TCP port; tells a new dashboard from the old one. */
  portListenerPidsFn?: (port: number) => Promise<number[]>;
}

class ForeignDashboardIdentityError extends Error {}

interface InternalState {
  healthy: boolean;
  lastCheck: string | null;
  consecutiveFailures: number;
  /** PAN-5987: hard failures (refused, reset, non-OK) in the current failure
   *  streak. Timeouts between them do not reset it, so a server that flaps
   *  between refused and timed-out probes still reaches failThreshold. */
  consecutiveHardFailures: number;
  patrolUnhealthySince: number | null;
  hasBecomeHealthy: boolean;
  bootGraceStartedAt: number;
  /** PAN-5974: start of the timeout-restart grace window — supervisor start,
   *  or the moment a restarted successor was spawned. Unlike
   *  `bootGraceStartedAt` it is not ended by a first healthy answer, because
   *  a fresh server's boot work (the conversation rescan) starts after it. */
  successorGraceStartedAt: number;
  /** When the current health-failure streak began; null while healthy. */
  failureStreakStartedAt: number | null;
  /** PAN-3522: timeout restarts since the dashboard last stayed healthy for
   *  bootGraceMs. Sets the successor's grace length; see successorGraceMs(). */
  timeoutRestartsWithoutHealth: number;
  /** When the current run of healthy answers began; null while failing. */
  healthyStreakStartedAt: number | null;
  /** Which timeout hold was last logged, so a hold logs once, not per poll. */
  loggedTimeoutHold: 'grace' | 'cpu' | null;
  restartAttempts: number[];
  gaveUp: boolean;
  lastError: string | null;
  restartInProgress: boolean;
  restartBlockedReason: string | null;
  restartBlockedUntil: number | null;
}

interface WatchdogPersistentState {
  restartAttempts: number[];
  gaveUp: boolean;
}

function watchdogStatePath(): string {
  return join(getOverdeckHome(), 'supervisor-watchdog.json');
}

function readWatchdogPersistentState(): WatchdogPersistentState {
  try {
    const parsed = JSON.parse(readFileSync(watchdogStatePath(), 'utf8')) as Partial<WatchdogPersistentState>;
    const restartAttempts = Array.isArray(parsed.restartAttempts)
      ? parsed.restartAttempts.filter((ts): ts is number => typeof ts === 'number' && Number.isFinite(ts))
      : [];
    return {
      restartAttempts,
      gaveUp: parsed.gaveUp === true,
    };
  } catch {
    return { restartAttempts: [], gaveUp: false };
  }
}

async function writeWatchdogPersistentState(state: WatchdogPersistentState): Promise<void> {
  const path = watchdogStatePath();
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(state, null, 2)}\n`, 'utf8');
  await rename(tmp, path);
}

export function parsePositiveIntEnv(value: string | undefined, fallback: number): number {
  if (value === undefined || value.trim() === '') return fallback;
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

export function readWatchdogConfig(
  env: NodeJS.ProcessEnv,
  dashboardApiPort: number,
  primaryRepoRoot = process.cwd(),
): SupervisorWatchdogConfig {
  return {
    enabled: env.OVERDECK_SUPERVISOR_WATCHDOG !== '0',
    dashboardApiPort,
    expectedIdentity: {
      repoRoot: resolve(primaryRepoRoot),
      mode: 'primary',
    },
    pollMs: parsePositiveIntEnv(env.OVERDECK_SUPERVISOR_POLL_MS, 10_000),
    failThreshold: parsePositiveIntEnv(env.OVERDECK_SUPERVISOR_FAIL_THRESHOLD, 3),
    busyFailThreshold: parsePositiveIntEnv(env.OVERDECK_SUPERVISOR_BUSY_FAIL_THRESHOLD, 12),
    starvedMaxMs: parsePositiveIntEnv(env.OVERDECK_SUPERVISOR_STARVED_MAX_MS, 15 * 60_000),
    maxRestarts: parsePositiveIntEnv(env.OVERDECK_SUPERVISOR_MAX_RESTARTS, 3),
    windowMs: parsePositiveIntEnv(env.OVERDECK_SUPERVISOR_WINDOW_MS, 5 * 60_000),
    requestTimeoutMs: parsePositiveIntEnv(env.OVERDECK_SUPERVISOR_TIMEOUT_MS, 10_000),
    bootGraceMs: parsePositiveIntEnv(env.OVERDECK_SUPERVISOR_BOOT_GRACE_MS, 5 * 60_000),
    backoffCapMs: parsePositiveIntEnv(env.OVERDECK_SUPERVISOR_BACKOFF_CAP_MS, 60 * 60_000),
  };
}

/** AbortSignal.timeout() rejects fetch with a TimeoutError (AbortError on older
 *  runtimes). Anything else — ECONNREFUSED, reset, non-OK status — means the
 *  server is genuinely down or broken, not merely starved for CPU. */
function isTimeoutError(error: unknown): boolean {
  return error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
}

export class SupervisorWatchdog {
  private readonly config: SupervisorWatchdogConfig;
  private readonly spawnRestart: SpawnRestart;
  private readonly log: LogFn;
  private readonly fetchFn: FetchFn;
  private readonly now: () => number;
  private readonly setIntervalFn: typeof setInterval;
  private readonly clearIntervalFn: typeof clearInterval;
  private readonly evictPortHoldersFn: (port: number) => Promise<PortEvictionResult>;
  private readonly assessCpuPressureFn: () => Promise<CpuPressureVerdict>;
  private readonly portListenerPidsFn: (port: number) => Promise<number[]>;
  private timer: ReturnType<typeof setInterval> | null = null;
  private runningCheck: Promise<void> | null = null;
  private readonly state: InternalState;

  constructor(deps: SupervisorWatchdogDeps) {
    const persistedState = readWatchdogPersistentState();
    this.config = deps.config;
    this.spawnRestart = deps.spawnRestart;
    this.log = deps.log;
    this.fetchFn = deps.fetchFn ?? fetch;
    this.now = deps.now ?? Date.now;
    this.setIntervalFn = deps.setIntervalFn ?? setInterval;
    this.clearIntervalFn = deps.clearIntervalFn ?? clearInterval;
    this.evictPortHoldersFn = deps.evictPortHoldersFn ?? evictPortHolders;
    this.assessCpuPressureFn = deps.assessCpuPressureFn ?? assessCpuPressure;
    this.portListenerPidsFn = deps.portListenerPidsFn ?? ((port) => pidsOnPort(port));
    const constructedAt = this.now();
    this.state = {
      healthy: true,
      lastCheck: null,
      consecutiveFailures: 0,
      consecutiveHardFailures: 0,
      patrolUnhealthySince: null,
      hasBecomeHealthy: false,
      bootGraceStartedAt: constructedAt,
      successorGraceStartedAt: constructedAt,
      failureStreakStartedAt: null,
      timeoutRestartsWithoutHealth: 0,
      healthyStreakStartedAt: null,
      loggedTimeoutHold: null,
      restartAttempts: persistedState.restartAttempts,
      gaveUp: persistedState.gaveUp,
      lastError: null,
      restartInProgress: false,
      restartBlockedReason: persistedState.gaveUp ? 'watchdog previously gave up; manual intervention required' : null,
      restartBlockedUntil: null,
    };
  }

  start(): void {
    if (!this.config.enabled || this.timer) return;
    this.timer = this.setIntervalFn(() => {
      void this.checkOnce();
    }, this.config.pollMs);
  }

  stop(): void {
    if (!this.timer) return;
    this.clearIntervalFn(this.timer);
    this.timer = null;
  }

  status(): SupervisorWatchdogStatus {
    return {
      healthy: this.state.healthy,
      lastCheck: this.state.lastCheck,
      consecutiveFailures: this.state.consecutiveFailures,
      consecutiveHardFailures: this.state.consecutiveHardFailures,
      restartAttempts: this.state.restartAttempts.map((ts) => new Date(ts).toISOString()),
      gaveUp: this.state.gaveUp,
      lastError: this.state.lastError,
      restartInProgress: this.state.restartInProgress,
      restartBlockedReason: this.state.restartBlockedReason,
      restartBlockedUntil: this.state.restartBlockedUntil === null
        ? null
        : new Date(this.state.restartBlockedUntil).toISOString(),
    };
  }

  async checkOnce(): Promise<void> {
    if (this.runningCheck) return this.runningCheck;
    this.runningCheck = this.runCheck().finally(() => {
      this.runningCheck = null;
    });
    return this.runningCheck;
  }

  private async runCheck(): Promise<void> {
    const startedAt = this.now();
    const checkedAt = new Date(startedAt).toISOString();
    const dashboardBaseUrl = `http://127.0.0.1:${this.config.dashboardApiPort}`;
    const url = `${dashboardBaseUrl}/api/health`;
    let restartReason: string | null = null;
    let restartLogReason: string | null = null;
    let restartEligibleForBootGrace = false;
    let timeoutRestart = false;
    let foreignDashboard = false;
    if (!this.state.gaveUp) {
      this.state.restartBlockedReason = null;
      this.state.restartBlockedUntil = null;
    }
    try {
      const response = await this.fetchFn(url, {
        signal: AbortSignal.timeout(this.config.requestTimeoutMs),
      });
      if (!response.ok) {
        throw new Error(`health check returned ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
      }
      await this.assertDashboardIdentity(response);
      this.state.hasBecomeHealthy = true;

      const patrolFailure = await this.assessDeaconPatrol(dashboardBaseUrl, startedAt);
      if (patrolFailure) {
        this.state.healthy = false;
        this.state.lastCheck = checkedAt;
        this.state.consecutiveFailures += 1;
        this.state.consecutiveHardFailures = 0;
        this.state.healthyStreakStartedAt = null;
        this.state.lastError = patrolFailure.message;
        if (!patrolFailure.restartReady) {
          this.state.restartBlockedReason = `waiting for the deacon patrol grace period: ${patrolFailure.message}`;
          return;
        }
        if (this.state.consecutiveFailures < this.config.busyFailThreshold) {
          this.state.restartBlockedReason = `waiting for ${this.config.busyFailThreshold} consecutive patrol failures (${this.state.consecutiveFailures}/${this.config.busyFailThreshold})`;
          if (this.state.consecutiveFailures === this.config.failThreshold) {
            await this.log(
              `watchdog: deacon patrol heartbeat stale but dashboard health is OK — `
              + `${this.state.consecutiveFailures} consecutive patrol failures; deferring restart until ${this.config.busyFailThreshold}`,
            );
          }
          return;
        }
        restartReason = patrolFailure.reason;
        restartLogReason = patrolFailure.logReason;
      } else {
        this.state.patrolUnhealthySince = null;
      }

      if (!restartReason) {
        const shouldPersistClear = this.state.restartAttempts.length > 0 || this.state.gaveUp;
        this.state.healthy = true;
        this.state.lastCheck = checkedAt;
        this.state.consecutiveFailures = 0;
        this.state.consecutiveHardFailures = 0;
        this.state.failureStreakStartedAt = null;
        this.state.loggedTimeoutHold = null;
        this.noteHealthyAnswer(startedAt);
        this.state.restartAttempts = [];
        this.state.gaveUp = false;
        this.state.lastError = null;
        this.state.restartBlockedReason = null;
        this.state.restartBlockedUntil = null;
        if (shouldPersistClear) {
          await this.persistState();
        }
        return;
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.state.healthy = false;
      this.state.lastCheck = checkedAt;
      this.state.consecutiveFailures += 1;
      this.state.failureStreakStartedAt ??= startedAt;
      this.state.healthyStreakStartedAt = null;
      // PAN-5987: a timeout does not reset the hard count. Before, a server
      // that alternated refused and timed-out probes never had 3 hard failures
      // in a row and waited out the whole timeout leash.
      if (!isTimeoutError(error)) this.state.consecutiveHardFailures += 1;
      this.state.lastError = message;
      foreignDashboard = error instanceof ForeignDashboardIdentityError;

      // Dead vs busy: hard failures (refused/reset/non-OK) restart at
      // failThreshold; timeout-only streaks wait for busyFailThreshold so a
      // server starved by verification gates isn't killed mid-pipeline.
      const hardDown = foreignDashboard || this.state.consecutiveHardFailures >= this.config.failThreshold;
      const busyStarved = this.state.consecutiveFailures >= this.config.busyFailThreshold;
      if (!hardDown && !busyStarved) {
        this.state.restartBlockedReason = this.state.consecutiveHardFailures > 0
          ? `waiting for ${this.config.failThreshold} hard failures in this failure streak (${this.state.consecutiveHardFailures}/${this.config.failThreshold})`
          : `waiting for ${this.config.busyFailThreshold} consecutive timeout failures (${this.state.consecutiveFailures}/${this.config.busyFailThreshold})`;
        if (this.state.consecutiveFailures === this.config.failThreshold) {
          await this.log(
            `watchdog: dashboard slow but alive (${this.state.lastError ?? 'timeout'}) — `
            + `${this.state.consecutiveFailures} consecutive timeouts; deferring restart until ${this.config.busyFailThreshold}`,
          );
        }
        return;
      }
      // Only a timeout gets the grace and CPU holds: a refused or non-OK probe
      // that lands on a long timeout streak still restarts as before.
      if (
        !hardDown
        && isTimeoutError(error)
        && !this.state.gaveUp
        && await this.holdTimeoutRestart(startedAt)
      ) return;
      restartReason = hardDown
        ? `dashboard unreachable: ${this.state.lastError ?? 'health check failed'}`
        : `sustained health-probe timeouts: ${this.state.lastError ?? 'health check timed out'}`;
      restartLogReason = hardDown ? 'dashboard unreachable' : 'sustained timeouts — dashboard starved';
      restartEligibleForBootGrace = hardDown;
      timeoutRestart = !hardDown;
    }

    if (this.state.gaveUp) {
      this.state.restartBlockedUntil = null;
      return;
    }

    if (foreignDashboard) {
      const eviction = await this.evictPortHoldersFn(this.config.dashboardApiPort);
      if (eviction.error) {
        const error = `NEEDS YOU: watchdog verified a foreign dashboard on port ${this.config.dashboardApiPort} but could not evict it (${eviction.error})`;
        this.state.gaveUp = true;
        this.state.lastError = error;
        this.state.restartBlockedReason = error;
        this.state.restartBlockedUntil = null;
        await this.persistState();
        await this.log(error);
        await writeRestartStatus({
          ts: new Date(startedAt).toISOString(),
          trigger: 'watchdog',
          success: false,
          error,
          durationMs: this.now() - startedAt,
          attempts: this.state.restartAttempts.length,
          gaveUp: true,
          reason: restartReason ?? 'foreign dashboard eviction failed',
          pid: process.pid,
        });
        return;
      }
      await this.log(`watchdog evicted foreign dashboard PID(s) ${eviction.pids.join(', ')} from port ${this.config.dashboardApiPort} with SIGTERM`);
      restartEligibleForBootGrace = false;
      this.state.gaveUp = false;
    }

    if (
      restartEligibleForBootGrace
      && !this.state.hasBecomeHealthy
      && startedAt - this.state.bootGraceStartedAt < this.config.bootGraceMs
    ) {
      const remainingMs = Math.max(0, this.config.bootGraceMs - (startedAt - this.state.bootGraceStartedAt));
      this.state.restartBlockedReason = `boot grace active after supervisor startup: ${restartLogReason ?? 'dashboard health check failed'}`;
      this.state.restartBlockedUntil = this.state.bootGraceStartedAt + this.config.bootGraceMs;
      await this.log(
        `watchdog: deferring restart during boot grace (${restartLogReason ?? 'dashboard health check failed'}); `
        + `${remainingMs}ms remaining`,
      );
      await this.persistState();
      return;
    }

    this.pruneRestartAttempts(startedAt);
    await this.persistState();
    if (this.state.gaveUp) return;

    if (!foreignDashboard && this.state.restartAttempts.length >= this.config.maxRestarts) {
      this.state.gaveUp = true;
      const error = `WATCHDOG GIVING UP — manual intervention required: ${this.state.lastError ?? 'dashboard health check failed'}`;
      this.state.restartBlockedReason = error;
      this.state.restartBlockedUntil = null;
      await this.persistState();
      await this.log(error);
      await writeRestartStatus({
        ts: new Date(startedAt).toISOString(),
        trigger: 'watchdog',
        success: false,
        error,
        durationMs: this.now() - startedAt,
        attempts: this.state.restartAttempts.length,
        gaveUp: true,
        reason: restartReason ?? restartLogReason ?? 'dashboard health check failed',
        pid: process.pid,
      });
      return;
    }

    const lock = await acquireRestartLock('supervisor watchdog');
    if (!lock) {
      if (foreignDashboard) {
        const error = 'NEEDS YOU: watchdog evicted a foreign dashboard but could not restart the primary because the restart lock is held';
        this.state.gaveUp = true;
        this.state.lastError = error;
        this.state.restartBlockedReason = error;
        this.state.restartBlockedUntil = null;
        await this.persistState();
        await this.log(error);
        await writeRestartStatus({
          ts: new Date(startedAt).toISOString(),
          trigger: 'watchdog',
          success: false,
          error,
          durationMs: this.now() - startedAt,
          attempts: this.state.restartAttempts.length,
          gaveUp: true,
          reason: restartReason ?? 'foreign dashboard restart lock held',
          pid: process.pid,
        });
        return;
      }
      const holder = await readRestartLockHolder();
      const heldBy = holder ? `PID ${holder.pid} (${holder.caller})` : 'another process';
      this.state.restartBlockedReason = `restart lock held by ${heldBy}`;
      this.state.restartBlockedUntil = null;
      await this.log(`watchdog restart skipped: ${this.state.restartBlockedReason}`);
      return;
    }

    this.state.restartBlockedReason = null;
    this.state.restartBlockedUntil = null;
    this.state.restartInProgress = true;
    this.state.restartAttempts.push(startedAt);
    await this.persistState();
    await this.log(
      `watchdog triggering dashboard restart after ${this.state.consecutiveFailures} consecutive failures `
      + `(${restartLogReason ?? 'dashboard health check failed'})`,
    );

    let restartError: string | null = null;
    let successorSpawnedAt: number | null = null;
    let sameServerPids: number[] | null = null;
    try {
      const listenersBefore = await this.portListenerPids();
      const result = await this.spawnRestart({ restartLockHeld: true });
      if (result.error) {
        restartError = result.error;
      } else {
        successorSpawnedAt = this.now();
        await this.log(`watchdog spawned pan restart --dashboard${result.pid ? ` (pid ${result.pid})` : ''}`);
        const doneFailure = result.done
          ? await result.done.then((): null => null, (error: unknown) => ({ error }))
          : null;
        if (doneFailure) {
          restartError = doneFailure.error instanceof Error ? doneFailure.error.message : String(doneFailure.error);
        }
        sameServerPids = await this.sameServerOnPort(listenersBefore);
      }
    } catch (error) {
      restartError = error instanceof Error ? error.message : String(error);
    } finally {
      this.state.restartInProgress = false;
      await lock.release();
    }

    // PAN-5974: once a new server holds the port, the predecessor's failure
    // streak no longer describes it, and it gets a full grace window before a
    // timeout streak can restart it. Before this, the streak stayed at 12 and
    // the very next timeout restarted the successor 20 s later. `pan restart`
    // can fail its own health wait and leave the new server running, so a
    // failed exit alone does not withhold the grace.
    // PAN-5987: a started `pan restart` does not prove a new server, though: it
    // can exit before it replaces the old one (a stage error, a refusal). When
    // the same process(es) still hold the port, the hung server keeps its
    // streak and gets no new grace.
    if (successorSpawnedAt !== null && sameServerPids !== null) {
      await this.log(
        `watchdog: pan restart left the same dashboard process(es) on port ${this.config.dashboardApiPort} `
        + `(pid ${sameServerPids.join(', ')}); keeping the failure streak, no new boot grace`,
      );
    } else if (successorSpawnedAt !== null) {
      this.state.consecutiveFailures = 0;
      this.state.consecutiveHardFailures = 0;
      this.state.failureStreakStartedAt = null;
      this.state.loggedTimeoutHold = null;
      // From the spawn, not from when `pan restart` returned: its own health
      // wait (up to 120 s) must not lengthen the grace.
      this.state.successorGraceStartedAt = successorSpawnedAt;
      // PAN-3522: a successor that never answers was restarted every grace
      // window forever (`windowMs` equals the grace, so maxRestarts never
      // trips on this path). Each timeout restart doubles the next grace.
      if (timeoutRestart) {
        this.state.timeoutRestartsWithoutHealth += 1;
        await this.logTimeoutBackoff();
      }
    }

    // PAN-2219: a successful restart gives the new server a fresh patrol-grace
    // window. A failed spawn did not create a successor, so re-arming grace
    // there only delays the next recovery attempt and restart-cap enforcement.
    if (!restartError) {
      this.state.patrolUnhealthySince = null;
      this.state.hasBecomeHealthy = false;
      this.state.bootGraceStartedAt = this.now();
    }

    await writeRestartStatus({
      ts: new Date(startedAt).toISOString(),
      trigger: 'watchdog',
      success: restartError === null,
      error: restartError ?? undefined,
      durationMs: this.now() - startedAt,
      attempts: this.state.restartAttempts.length,
      reason: restartReason ?? 'dashboard health check failed',
      pid: process.pid,
    });
    if (restartError) {
      this.state.restartBlockedReason = `previous restart failed: ${restartError}`;
      await this.log(`watchdog restart failed: ${restartError}`);
    }
  }

  /**
   * PAN-5974: decide whether a timeout streak that reached busyFailThreshold
   * must still wait. Returns true (and records why) when the server is inside
   * its grace window, or when host CPU is saturated and the streak is shorter
   * than starvedMaxMs. Hard failures (refused, reset, non-OK) never come here.
   */
  private async holdTimeoutRestart(startedAt: number): Promise<boolean> {
    const graceEndsAt = this.state.successorGraceStartedAt + this.successorGraceMs();
    if (startedAt < graceEndsAt) {
      this.state.restartBlockedReason = 'boot grace active for the restarted dashboard: sustained timeouts';
      this.state.restartBlockedUntil = graceEndsAt;
      if (this.state.loggedTimeoutHold !== 'grace') {
        this.state.loggedTimeoutHold = 'grace';
        await this.log(
          `watchdog: dashboard timing out inside its boot grace (${this.state.consecutiveFailures} consecutive timeouts); `
          + `holding restart for ${graceEndsAt - startedAt}ms`,
        );
      }
      return true;
    }

    const verdict = await this.assessCpuPressureFn().catch(() => null);
    const streakStartedAt = this.state.failureStreakStartedAt ?? startedAt;
    const starvedUntil = streakStartedAt + this.config.starvedMaxMs;
    if (!verdict?.saturated || startedAt >= starvedUntil) return false;

    const pressure = `${verdict.signal} ${verdict.reading} >= ${verdict.threshold}`;
    this.state.restartBlockedReason = `host CPU saturated (${pressure}): dashboard starved, not dead`;
    this.state.restartBlockedUntil = starvedUntil;
    if (this.state.loggedTimeoutHold !== 'cpu') {
      this.state.loggedTimeoutHold = 'cpu';
      await this.log(
        `watchdog: dashboard starved — host CPU saturated (${pressure}); not restarting after `
        + `${this.state.consecutiveFailures} consecutive timeouts; it restarts if the timeouts last until `
        + `${new Date(starvedUntil).toISOString()}, or at once if the dashboard stops accepting connections`,
      );
    }
    return true;
  }

  /**
   * PAN-3522: the successor's timeout grace. The supervisor's own start and the
   * first timeout restart get bootGraceMs; each further timeout restart without
   * sustained health doubles it, up to backoffCapMs.
   */
  private successorGraceMs(): number {
    const doublings = Math.max(0, this.state.timeoutRestartsWithoutHealth - 1);
    const cap = Math.max(this.config.backoffCapMs, this.config.bootGraceMs);
    // 2 ** doublings overflows to Infinity long before it matters; min() caps it.
    return Math.min(this.config.bootGraceMs * 2 ** doublings, cap);
  }

  /**
   * PAN-3522: reset the timeout backoff once the dashboard has answered
   * healthy for bootGraceMs in a row. One healthy answer is not enough: a
   * fresh server answers once before its boot work starts (see
   * successorGraceStartedAt), and resetting there would undo the backoff on
   * every cycle.
   */
  private noteHealthyAnswer(startedAt: number): void {
    this.state.healthyStreakStartedAt ??= startedAt;
    if (startedAt - this.state.healthyStreakStartedAt >= this.config.bootGraceMs) {
      this.state.timeoutRestartsWithoutHealth = 0;
    }
  }

  private async logTimeoutBackoff(): Promise<void> {
    const restarts = this.state.timeoutRestartsWithoutHealth;
    if (restarts < 2) return;
    const graceMs = this.successorGraceMs();
    const atCap = graceMs >= this.config.backoffCapMs;
    await this.log(
      `${atCap ? 'NEEDS YOU: ' : ''}watchdog: ${restarts} timeout restarts without a sustained healthy answer; `
      + `the next timeout restart waits ${Math.round(graceMs / 60_000)} min${atCap ? ' (backoff cap)' : ''}`,
    );
  }

  /** Listener PIDs on the dashboard port, or null when the lookup failed. */
  private async portListenerPids(): Promise<number[] | null> {
    try {
      return await this.portListenerPidsFn(this.config.dashboardApiPort);
    } catch {
      return null;
    }
  }

  /**
   * PAN-5987: the PIDs of the pre-restart server when it still holds the port
   * and no new process does; null when a new server may hold it. Only positive
   * evidence withholds the successor grace: an empty or failed lookup counts
   * as a possible successor, because a wrongly withheld grace restarts a
   * booting successor 10 s later (the PAN-5974 storm).
   */
  private async sameServerOnPort(before: number[] | null): Promise<number[] | null> {
    const after = await this.portListenerPids();
    if (before === null || after === null || after.length === 0) return null;
    return after.some((pid) => !before.includes(pid)) ? null : after;
  }

  private pruneRestartAttempts(now: number): void {
    const cutoff = now - this.config.windowMs;
    this.state.restartAttempts = this.state.restartAttempts.filter((ts) => ts >= cutoff);
  }

  private async assertDashboardIdentity(response: FetchResponse): Promise<void> {
    const expectedIdentity = this.config.expectedIdentity;
    if (!expectedIdentity) return;
    if (!response.json) {
      throw new Error('health check returned no JSON body');
    }

    const body = await response.json().catch(() => null) as unknown;
    const payload = body && typeof body === 'object' ? body as Record<string, unknown> : {};
    const repoRoot = typeof payload.repoRoot === 'string' ? payload.repoRoot : '(missing)';
    const mode = typeof payload.mode === 'string' ? payload.mode : '(missing)';
    if (repoRoot === expectedIdentity.repoRoot && mode === expectedIdentity.mode) return;

    throw new ForeignDashboardIdentityError(`port held by non-${expectedIdentity.mode} server (cwd=${repoRoot}, mode=${mode})`);
  }

  private async assessDeaconPatrol(
    dashboardBaseUrl: string,
    nowMs: number,
  ): Promise<{ message: string; restartReady: boolean; reason: string; logReason: string } | null> {
    const response = await this.fetchFn(`${dashboardBaseUrl}/api/deacon/status`, {
      signal: AbortSignal.timeout(this.config.requestTimeoutMs),
    });
    if (!response.ok) {
      throw new Error(`deacon status check returned ${response.status}${response.statusText ? ` ${response.statusText}` : ''}`);
    }
    if (!response.json) {
      throw new Error('deacon status check returned no JSON body');
    }

    const status = await response.json();
    const record = status && typeof status === 'object' ? status as Record<string, unknown> : {};
    const isRunning = record.isRunning === true;
    if (!isRunning) {
      this.state.patrolUnhealthySince = null;
      return null;
    }

    // PAN-3917: deacon-lite keeps no heartbeat file and the dashboard process
    // only reports a run timestamp when the deacon child has relayed one. A
    // missing timestamp is therefore not evidence of a dead deacon (the
    // pre-cut "heartbeat missing" verdict restart-looped the dashboard every
    // three minutes after the cut). Only a reported-but-stale or invalid
    // timestamp is a failure; liveness of the child is `isRunning` above.
    // PAN-3922: the interval and the run timestamp come from the relayed
    // deaconLite shape only — the top-level record's now-removed
    // pre-cut interval/timestamp fields are never read.
    const deaconLite = record.deaconLite && typeof record.deaconLite === 'object'
      ? record.deaconLite as Record<string, unknown>
      : {};
    const interval = typeof deaconLite.intervalMs === 'number' && Number.isFinite(deaconLite.intervalMs) && deaconLite.intervalMs > 0
      ? deaconLite.intervalMs
      : 60_000;
    const staleAfterMs = interval * 3;
    const lastPatrol = typeof deaconLite.lastRunAt === 'string' ? deaconLite.lastRunAt : null;

    if (!lastPatrol) {
      this.state.patrolUnhealthySince = null;
      return null;
    }

    const lastPatrolMs = Date.parse(lastPatrol);
    if (!Number.isFinite(lastPatrolMs)) {
      return {
        message: `deacon patrol heartbeat invalid: ${lastPatrol}`,
        restartReady: true,
        reason: `deacon patrol heartbeat invalid: ${lastPatrol}`,
        logReason: 'deacon patrol heartbeat invalid',
      };
    }

    const ageMs = Math.max(0, nowMs - lastPatrolMs);
    if (ageMs <= staleAfterMs) return null;
    return {
      message: `deacon patrol heartbeat stale for ${Math.floor(ageMs / 1000)}s`,
      restartReady: true,
      reason: `deacon patrol heartbeat stale for ${Math.floor(ageMs / 1000)}s (threshold ${Math.ceil(staleAfterMs / 1000)}s)`,
      logReason: 'deacon patrol heartbeat stale',
    };
  }

  private async persistState(): Promise<void> {
    await writeWatchdogPersistentState({
      restartAttempts: this.state.restartAttempts,
      gaveUp: this.state.gaveUp,
    });
  }
}
