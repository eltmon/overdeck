/**
 * Overdeck platform stack lifecycle — dashboard + CLIProxy + Traefik.
 *
 * Used by `pan up`, `pan down`, and `pan restart`. Provides scoped primitives so
 * a dashboard restart does not strand the system or tear down unrelated shared
 * sidecars.
 *
 * Scope rules (must be preserved — see tests):
 *   - `restartDashboard()`      MUST NOT stop CLIProxy or Traefik.
 *   - `restartCliproxy()`       MUST NOT stop the dashboard or Traefik.
 *   - `restartTraefik()`        MUST NOT stop the dashboard or CLIProxy.
 *   - `stopFullStack()`         Stops everything (the nuclear option, used by `pan down`).
 *
 * Health-gating: each stage reports success only after the component's healthcheck
 * passes, or fails with an explicit `{ stage, reason }` on timeout.
 *
 * Shared with the supervisor sidecar. Keep shell/process I/O asynchronous so
 * lifecycle checks cannot block its request loop.
 */

import { spawn, exec, execFile } from 'child_process';
import { promisify } from 'util';
import { existsSync, mkdirSync, openSync, readFileSync } from 'fs';
import { open as openFile, stat } from 'fs/promises';
import { join } from 'path';
import { parse as parseToml } from '@iarna/toml';
import { LOGS_DIR, OVERDECK_HOME, TRAEFIK_DIR, CONFIG_FILE } from './paths.js';
import { readDevSupervisorMarker } from './dev-supervisor.js';
import { writeDashboardStopIntent } from './dashboard-stop-intent.js';
import { announceDashboardRestart } from './dashboard-restart-notice.js';

const execAsync = promisify(exec);

/** Without a shell, so a time limit stops `docker` itself. */
async function dockerCompose(args: readonly string[], cwd: string, limitMs?: number): Promise<void> {
  await promisify(execFile)('docker', ['compose', ...args], { cwd, timeout: limitMs });
}

/**
 * Minimum health-wait budget: a dashboard cold boot cannot bind + answer
 * /api/health faster than this, so anything below it is a guaranteed false
 * failure — and a false failure here used to reap the healthy new server,
 * leaving ZERO listeners (#3099, 2026-07-26 dashboard-down incident caused by
 * `--health-timeout 120` being read as 120ms).
 */
const MIN_HEALTH_TIMEOUT_MS = 1000;

/**
 * Parse the operator-facing `--health-timeout` flag. Bare numbers are
 * milliseconds (back-compat) but floored at MIN_HEALTH_TIMEOUT_MS; `s`/`m`
 * suffixes give seconds/minutes (`120s`, `2m`). Throws on garbage, NaN, and
 * sub-floor values with the unit spelled out — the incident above came from
 * the operator reasonably assuming seconds.
 */
export function parseHealthTimeoutMs(value: string | undefined, defaultMs: number): number {
  if (value === undefined || value === '') return defaultMs;
  const m = value.trim().match(/^(\d+)(ms|s|m)?$/i);
  if (!m) {
    throw new Error(
      `--health-timeout must be a positive integer with an optional unit suffix ` +
      `(e.g. "30000", "30s", "2m"), got "${value}"`,
    );
  }
  const n = Number.parseInt(m[1], 10);
  const unit = (m[2] ?? 'ms').toLowerCase();
  const ms = unit === 'ms' ? n : unit === 's' ? n * 1000 : n * 60_000;
  if (ms < MIN_HEALTH_TIMEOUT_MS) {
    const hint = m[2] ? '' : ` — did you mean ${n}s?`;
    throw new Error(
      `--health-timeout of ${ms}ms is below the ${MIN_HEALTH_TIMEOUT_MS}ms floor; ` +
      `a dashboard cold boot cannot health-check that fast${hint}`,
    );
  }
  return ms;
}

/** Human-readable timeout for health-gate messages (`120s` / `500ms`). */
function formatTimeoutMs(timeoutMs: number): string {
  if (timeoutMs >= 1000 && timeoutMs % 1000 === 0) return `${timeoutMs / 1000}s`;
  return `${timeoutMs}ms`;
}

export const DASHBOARD_LOG_FILE = join(LOGS_DIR, 'dashboard.log');

/**
 * Build the stdio tuple for a detached dashboard spawn. Writes stdout+stderr
 * to `~/.overdeck/logs/dashboard.log` (append) so `pan up --detach` failures
 * leave a paper trail instead of vanishing into /dev/null. Falls back to
 * 'ignore' if the log file cannot be opened.
 */
export function openDashboardLogStdio(): ['ignore', number | 'ignore', number | 'ignore'] {
  try {
    mkdirSync(LOGS_DIR, { recursive: true });
    const fd = openSync(DASHBOARD_LOG_FILE, 'a');
    return ['ignore', fd, fd];
  } catch (err) {
    // Don't silently discard the dashboard's output (PAN-1552). Surface why the
    // log file could not be opened so a detached `pan up` failure isn't invisible.
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(
      `[pan up] could not open ${DASHBOARD_LOG_FILE} for logging: ${msg} — dashboard output will not be captured\n`,
    );
    return ['ignore', 'ignore', 'ignore'];
  }
}

export interface PlatformConfig {
  dashboardPort: number;
  dashboardApiPort: number;
  traefikEnabled: boolean;
  traefikDomain: string;
  traefikDir: string;
}

export interface StageFailure {
  stage: 'herdr' | 'traefik' | 'cliproxy' | 'dashboard';
  reason: string;
  recovery?: 'dashboard-left-running';
}

export class StageError extends Error {
  constructor(public readonly failure: StageFailure) {
    super(`[${failure.stage}] ${failure.reason}`);
    this.name = 'StageError';
  }
}

class EaddrinuseSpawnError extends StageError {}
class DashboardPortsReleasedError extends StageError {}

type PidSurvivorProbe = (pid: number) => Promise<string | null>;

type DashboardStopOptions = {
  graceTimeoutMs?: number;
  portOwnerProbe?: (port: number) => Promise<number[]>;
  pidSurvivorProbe?: PidSurvivorProbe;
  /** Records that a stop door ends this run (PAN-6465); tests pass a fake. Never rejects. */
  writeStopIntent?: (targetPids: readonly number[]) => Promise<void>;
  /**
   * PAN-8411: tells open pages that this stop is part of a planned restart, before the first SIGTERM.
   * No default: `pan down` and `pan up` leave it out, so their pages say the server is unreachable. Never rejects.
   */
  announceRestart?: (apiPort: number) => Promise<void>;
};

export function readPlatformConfig(): PlatformConfig {
  const defaults: PlatformConfig = {
    dashboardPort: 3010,
    dashboardApiPort: 3011,
    traefikEnabled: false,
    traefikDomain: 'overdeck.localhost',
    traefikDir: TRAEFIK_DIR,
  };
  if (!existsSync(CONFIG_FILE)) return defaults;
  try {
    const config = parseToml(readFileSync(CONFIG_FILE, 'utf-8')) as any;
    return {
      dashboardPort: config.dashboard?.port || defaults.dashboardPort,
      dashboardApiPort: config.dashboard?.api_port || defaults.dashboardApiPort,
      traefikEnabled: config.traefik?.enabled === true,
      traefikDomain: config.traefik?.domain || defaults.traefikDomain,
      traefikDir: join(OVERDECK_HOME, 'traefik'),
    };
  } catch {
    return defaults;
  }
}

// ─── Port / process helpers ───────────────────────────────────────────────────

export type PortProbeExec = (command: string) => Promise<{ stdout: string | Buffer }>;

const defaultPortProbeExec: PortProbeExec = async (command) => {
  const { stdout } = await execAsync(command);
  return { stdout };
};

function parsePidList(output: string | Buffer): number[] {
  return [...new Set(String(output)
    .split(/\s+/)
    .map(value => Number(value.trim()))
    .filter(pid => Number.isInteger(pid) && pid > 0))];
}

function parseSsListenerPids(output: string | Buffer, port: number): number[] {
  const pids = new Set<number>();
  const portPattern = new RegExp(`(?:^|\\s)\\S*:${port}(?:\\s|$)`);
  for (const line of String(output).split('\n')) {
    if (!portPattern.test(line)) continue;
    for (const match of line.matchAll(/pid=(\d+)/g)) {
      pids.add(Number(match[1]));
    }
  }
  return [...pids];
}

function isEmptyExitOne(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const failure = error as { code?: number | string; stdout?: string | Buffer };
  return Number(failure.code) === 1 && String(failure.stdout ?? '').trim() === '';
}

export async function pidsOnPort(port: number, run: PortProbeExec = defaultPortProbeExec): Promise<number[]> {
  const probes = [
    {
      tool: 'lsof',
      command: `lsof -nP -iTCP:${port} -sTCP:LISTEN -t`,
      parse: parsePidList,
      emptyExitOne: true,
    },
    {
      tool: 'fuser',
      command: `fuser ${port}/tcp`,
      parse: parsePidList,
      emptyExitOne: true,
    },
    {
      tool: 'ss',
      command: 'ss -ltnp',
      parse: (output: string | Buffer) => parseSsListenerPids(output, port),
      emptyExitOne: false,
    },
  ];

  for (const probe of probes) {
    try {
      const { stdout } = await run(probe.command);
      return probe.parse(stdout);
    } catch (error) {
      if (probe.emptyExitOne && isEmptyExitOne(error)) return [];
    }
  }

  console.warn(`[dashboard] could not inspect port ${port}; lsof, fuser, and ss all failed to execute`);
  return [];
}

async function sleep(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

function killPidsSync(pids: number[], signal: NodeJS.Signals | number): void {
  for (const pid of pids) {
    try {
      process.kill(pid, signal);
    } catch {
      // already dead
    }
  }
}

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM proves that the pid exists but belongs to another user. Any other
    // probe failure is not positive liveness evidence and must not block the
    // replacement dashboard from starting.
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Wait until none of the processes lives, or until `deadline`. */
async function waitForPidsGone(pids: readonly number[], deadline: number): Promise<void> {
  while (pids.some(isPidAlive) && Date.now() < deadline) await sleep(100);
}

async function waitForPortFree(
  port: number,
  timeoutMs: number,
  portOwnerProbe: (port: number) => Promise<number[]> = pidsOnPort,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const pids = await portOwnerProbe(port);
    if (pids.length === 0) return true;
    await sleep(100);
  }
  return false;
}

async function describePid(pid: number): Promise<string> {
  try {
    const { stdout } = await execAsync(`ps -p ${pid} -o pid=,cmd=`);
    return stdout.trim().replace(/\s+/g, ' ') || 'unknown';
  } catch {
    return 'unknown';
  }
}

async function describeSurvivingPid(pid: number): Promise<string | null> {
  try {
    const { stdout } = await execAsync(`ps -p ${pid} -o pid=,stat=,cmd=`);
    const description = stdout.trim().replace(/\s+/g, ' ');
    if (!description) return null;

    const state = description.split(' ')[1] ?? '';
    if (state.startsWith('Z') || state.startsWith('X')) return null;
    return isPidAlive(pid) ? description : null;
  } catch {
    // The process disappeared between the kill(0) sample and ps. That race used
    // to become the fatal "cmd: unknown survived SIGKILL" false positive.
    return null;
  }
}

/** kill(0) failed with ESRCH: no process has this pid. EPERM means it exists. */
function pidProvenGone(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/**
 * Is a spawned dashboard pid PROVEN dead (PAN-3899)? Only positive evidence
 * counts: kill(0) answering ESRCH, or ps reporting a zombie (`Z`/`X`). A ps
 * that fails (fork failing under memory pressure, no ps binary) proves
 * nothing, so the pid stays "not proven dead" and a timed-out reload keeps the
 * PAN-3128 left-running promotion instead of deleting a live server's tree.
 */
async function spawnedPidProvenDead(pid: number): Promise<boolean> {
  if (pidProvenGone(pid)) return true;
  try {
    const { stdout } = await execAsync(`ps -p ${pid} -o stat=`);
    const state = stdout.trim();
    return state.startsWith('Z') || state.startsWith('X');
  } catch {
    // ps also exits non-zero when the pid vanished after the kill(0) sample;
    // only a fresh ESRCH turns that into "dead".
    return pidProvenGone(pid);
  }
}

async function fileSizeOrZero(path: string): Promise<number> {
  try {
    return (await stat(path)).size;
  } catch {
    return 0;
  }
}

async function readAppendedLog(path: string, offset: number): Promise<{ text: string; offset: number }> {
  let size: number;
  try {
    size = (await stat(path)).size;
  } catch {
    return { text: '', offset: 0 };
  }
  const start = size < offset ? 0 : offset;
  if (size <= start) return { text: '', offset: size };

  let file: Awaited<ReturnType<typeof openFile>>;
  try {
    file = await openFile(path, 'r');
  } catch {
    return { text: '', offset: 0 };
  }
  try {
    const buffer = Buffer.alloc(size - start);
    const { bytesRead } = await file.read(buffer, 0, buffer.length, start);
    return { text: buffer.subarray(0, bytesRead).toString('utf8'), offset: start + bytesRead };
  } catch {
    return { text: '', offset: start };
  } finally {
    await file.close().catch(() => {});
  }
}

function createEaddrinuseProbe(
  logPath: string,
  initialOffset: number,
  port: number,
  portOwnerProbe: (port: number) => Promise<number[]>,
  pidDescriptor: (pid: number) => Promise<string>,
): () => Promise<StageError | null> {
  let offset = initialOffset;
  let carry = '';
  return async () => {
    const appended = await readAppendedLog(logPath, offset);
    offset = appended.offset;
    const text = carry + appended.text;
    carry = text.slice(-10);
    if (!/EADDRINUSE/.test(text)) return null;

    const ownerPid = (await portOwnerProbe(port))[0] ?? null;
    const owner = ownerPid === null
      ? 'an unresolved PID'
      : `PID ${ownerPid} (cmd: ${await pidDescriptor(ownerPid)})`;
    return new EaddrinuseSpawnError({
      stage: 'dashboard',
      reason: `port ${port} is owned by ${owner} — the freshly spawned server crashed with EADDRINUSE`,
    });
  };
}

async function stopDashboardBody(
  config: PlatformConfig,
  opts: DashboardStopOptions = {},
): Promise<void> {
  const graceMs = opts.graceTimeoutMs ?? 5000;
  const ports = [config.dashboardPort, config.dashboardApiPort];
  const portOwnerProbe = opts.portOwnerProbe ?? pidsOnPort;
  const pidSurvivorProbe = opts.pidSurvivorProbe ?? describeSurvivingPid;
  const writeStopIntent = opts.writeStopIntent ?? writeDashboardStopIntent;

  // Before any signal: the server cannot tell its pages once it is stopping (PAN-8411).
  await opts.announceRestart?.(config.dashboardApiPort);

  // 0. If an interactive `pan dev` session owns these ports, route the stop to
  //    the supervisor itself rather than port-killing its children. The dev
  //    supervisor respawns any child that dies while it is up, so killing the
  //    children directly would race its recovery logic. SIGTERMing the
  //    supervisor sets its `shuttingDown` flag → graceful teardown, marker
  //    cleared, no respawn. (PAN: dashboard-dev-resilience)
  const dev = readDevSupervisorMarker();
  if (dev && dev.dashboardPort === config.dashboardPort && dev.apiPort === config.dashboardApiPort) {
    // Record the stop intent first so the dashboard stamps `cleanExitCause: 'operator'` (PAN-6465).
    await writeStopIntent([dev.pid]);
    killPidsSync([dev.pid], 'SIGTERM');
    const freed = await Promise.all(ports.map((p) => waitForPortFree(p, graceMs, portOwnerProbe)));
    if (freed.every(Boolean)) return;
    // Supervisor failed to release the ports in time — escalate, then fall
    // through to the normal port-based teardown to mop up orphaned children.
    killPidsSync([dev.pid], 'SIGKILL');
  }

  // 1. Collect pids across both ports, then SIGTERM.
  const allPids = new Set<number>();
  for (const p of ports) {
    for (const pid of await portOwnerProbe(p)) allPids.add(pid);
  }
  if (allPids.size === 0) return;

  // Record the stop intent first so the dashboard stamps `cleanExitCause: 'operator'` (PAN-6465).
  await writeStopIntent([...allPids]);
  killPidsSync([...allPids], 'SIGTERM');
  const graceEnd = Date.now() + graceMs;

  // 2. Wait for ports to free, then for the processes to end: the server closes its ports first and still
  // saves its state (PAN-8411). Both waits share the one grace after SIGTERM. A process that outlives it is
  // still part of this teardown, so include it in the SIGKILL set.
  const freed = await Promise.all(ports.map((p) => waitForPortFree(p, graceMs, portOwnerProbe)));
  await waitForPidsGone([...allPids], graceEnd);
  const stubbornPids = new Set([...allPids].filter(isPidAlive));
  if (!freed.every(Boolean)) {
    for (const p of ports) {
      for (const pid of await portOwnerProbe(p)) stubbornPids.add(pid);
    }
  }
  if (stubbornPids.size > 0) killPidsSync([...stubbornPids], 'SIGKILL');

  const finalFreed = await Promise.all(ports.map((p) => waitForPortFree(p, 2000, portOwnerProbe)));
  const survivorFailures: string[] = [];
  for (const pid of allPids) {
    const description = await pidSurvivorProbe(pid);
    if (description !== null) {
      survivorFailures.push(`PID ${pid} (cmd: ${description}) survived SIGKILL`);
    }
  }
  const portFailures: string[] = [];
  for (const [index, port] of ports.entries()) {
    if (finalFreed[index]) continue;
    for (const pid of await portOwnerProbe(port)) {
      portFailures.push(`port ${port} still held by PID ${pid} (cmd: ${await describePid(pid)})`);
    }
  }
  const failures = [...survivorFailures, ...portFailures];
  if (failures.length > 0) {
    const Failure = portFailures.length === 0 ? DashboardPortsReleasedError : StageError;
    throw new Failure({
      stage: 'dashboard',
      reason: failures.join('; '),
    });
  }
}

async function waitForDashboardHealthBody(
  apiPort: number,
  opts: {
    timeoutMs?: number;
    pollIntervalMs?: number;
    expectedIdentity?: { repoRoot: string; mode: 'primary' | 'peer' };
    expectedPid?: number;
    pollFailure?: () => Promise<StageError | null>;
  } = {},
): Promise<void> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 250;
  const url = `http://127.0.0.1:${apiPort}/api/health`;
  const deadline = Date.now() + timeoutMs;

  let lastError = 'never got a response';
  let lastResponderPid: number | null = null;
  while (Date.now() < deadline) {
    const pollFailure = await opts.pollFailure?.();
    if (pollFailure) throw pollFailure;
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) {
        if (!opts.expectedIdentity && opts.expectedPid === undefined) return;
        const body = await res.json().catch(() => null) as unknown;
        const payload = body && typeof body === 'object' ? body as Record<string, unknown> : {};
        const reportedPid = typeof payload.pid === 'number' && Number.isInteger(payload.pid) && payload.pid > 0
          ? payload.pid
          : null;
        if (reportedPid !== null) lastResponderPid = reportedPid;

        if (opts.expectedIdentity) {
          const repoRoot = typeof payload.repoRoot === 'string' ? payload.repoRoot : '(missing)';
          const mode = typeof payload.mode === 'string' ? payload.mode : '(missing)';
          if (repoRoot !== opts.expectedIdentity.repoRoot || mode !== opts.expectedIdentity.mode) {
            lastError = `port held by non-${opts.expectedIdentity.mode} server (cwd=${repoRoot}, mode=${mode})`;
            await sleep(pollIntervalMs);
            continue;
          }
        }

        if (opts.expectedPid !== undefined && reportedPid !== opts.expectedPid) {
          lastError =
            `port answered by pid ${reportedPid ?? '(unreported)'} — ` +
            `not the freshly spawned server (pid ${opts.expectedPid})`;
          await sleep(pollIntervalMs);
          continue;
        }
        return;
      } else {
        lastError = `HTTP ${res.status}`;
      }
    } catch (err: any) {
      lastError = err?.message || String(err);
    }
    await sleep(pollIntervalMs);
  }
  const responderDetails = lastResponderPid === null
    ? ''
    : `; responder PID ${lastResponderPid} command: ${await describePid(lastResponderPid)}`;
  throw new StageError({
    stage: 'dashboard',
    reason:
      `health check at ${url} did not pass within ${formatTimeoutMs(timeoutMs)} ` +
      `(last: ${lastError}${responderDetails})`,
  });
}

/** Poll until Traefik serves 200 at the domain; resolves false on timeout. Never rejects. */
export async function waitForTraefikHealth(
  traefikDomain: string,
  opts: { timeoutMs?: number; pollIntervalMs?: number } = {},
): Promise<boolean> {
  const timeoutMs = opts.timeoutMs ?? 15_000;
  const pollIntervalMs = opts.pollIntervalMs ?? 250;
  const url = `https://${traefikDomain}/api/health`;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return true;
    } catch {
      // ignore — keep polling until deadline
    }
    await sleep(pollIntervalMs);
  }
  return false;
}

async function startTraefikBody(config: PlatformConfig, limitMs?: number): Promise<void> {
  if (!config.traefikEnabled) return;
  if (!existsSync(config.traefikDir)) {
    throw new StageError({
      stage: 'traefik',
      reason: `Traefik directory missing: ${config.traefikDir}. Run \`pan install\`.`,
    });
  }
  // PAN-4299: publish on the configured bind address before `up -d`, which
  // recreates the container when the file changed. A failed migration never blocks the start.
  try {
    const { migrateTraefikCompose } = await import('./traefik.js');
    migrateTraefikCompose(join(config.traefikDir, 'docker-compose.yml'));
  } catch (err) {
    console.warn(`[platform-lifecycle] Traefik compose migration failed: ${err instanceof Error ? err.message : String(err)}`);
  }
  try {
    await dockerCompose(['up', '-d'], config.traefikDir, limitMs);
  } catch (err: any) {
    throw new StageError({
      stage: 'traefik',
      reason: err?.killed
        ? `docker compose up did not finish within ${(limitMs ?? 0) / 1000}s and was stopped; check that Docker is running`
        : `docker compose up failed: ${err?.stderr || err?.message || String(err)}`,
    });
  }
}

/** Stop the Traefik container (best effort). Never rejects. `limitMs` ends a `docker` that hangs (PAN-7054). */
export async function stopTraefik(config: PlatformConfig, limitMs?: number): Promise<void> {
  if (!existsSync(config.traefikDir)) return;
  try {
    await dockerCompose(['down'], config.traefikDir, limitMs);
  } catch (err: any) {
    // non-fatal: traefik may already be down
    if (err?.killed) console.warn(`[traefik] docker compose down did not finish within ${(limitMs ?? 0) / 1000}s and was stopped`);
  }
}

// ─── Scoped restart orchestrators ─────────────────────────────────────────────

export interface RestartResult {
  stage: 'traefik' | 'cliproxy' | 'dashboard' | 'full';
  success: boolean;
  failure?: StageFailure;
}

export interface DashboardSpawnHandle {
  stop: () => Promise<void> | void;
  pid?: () => Promise<number | null>;
  /** The transient systemd unit the server runs in, when it runs in one. */
  unit?: string;
}

export interface DashboardRestartResult {
  ownershipVerified: boolean;
  spawnedPid: number | null;
}

async function restartDashboardBody(
  config: PlatformConfig,
  startDashboardFn: () => Promise<DashboardSpawnHandle | void> | DashboardSpawnHandle | void,
  opts: {
    healthTimeoutMs?: number;
    expectedIdentity?: { repoRoot: string; mode: 'primary' | 'peer' };
    eaddrinuseLogPath?: string;
    portOwnerProbe?: (port: number) => Promise<number[]>;
    pidDescriptor?: (pid: number) => Promise<string>;
    pidSurvivorProbe?: PidSurvivorProbe;
    /**
     * Is the spawned server still alive after a failed health wait? Resolve
     * false only for a pid proven dead; the default is a kill(0) probe with ps
     * used only to spot a zombie.
     */
    spawnedPidAlive?: (pid: number) => Promise<boolean>;
    announceRestart?: DashboardStopOptions['announceRestart'];
  } = {},
): Promise<DashboardRestartResult> {
  try {
    await stopDashboardBody(config, {
      announceRestart: opts.announceRestart ?? announceDashboardRestart,
      portOwnerProbe: opts.portOwnerProbe,
      pidSurvivorProbe: opts.pidSurvivorProbe,
    });
  } catch (error) {
    if (!(error instanceof DashboardPortsReleasedError)) throw error;
    console.warn(`[dashboard] ${error.failure.reason}; ports are free, continuing restart`);
  }
  const logPath = opts.eaddrinuseLogPath ?? DASHBOARD_LOG_FILE;
  const logOffset = await fileSizeOrZero(logPath);
  const handle = await startDashboardFn();
  const spawnedPid = await handle?.pid?.() ?? null;
  const pollFailure = handle?.pid
    ? createEaddrinuseProbe(
        logPath,
        logOffset,
        config.dashboardApiPort,
        opts.portOwnerProbe ?? pidsOnPort,
        opts.pidDescriptor ?? describePid,
      )
    : undefined;
  try {
    await waitForDashboardHealthBody(config.dashboardApiPort, {
      timeoutMs: opts.healthTimeoutMs,
      expectedIdentity: opts.expectedIdentity,
      expectedPid: spawnedPid ?? undefined,
      pollFailure,
    });
  } catch (error) {
    if (error instanceof EaddrinuseSpawnError) throw error;
    // #3099: NEVER reap the freshly spawned server on a health timeout. The old
    // policy killed the new server after a false-fast health check and exited
    // with zero listeners — a full dashboard outage caused by a slow-but-healthy
    // boot. Leaving the spawn costs nothing: a slow boot comes healthy on its
    // own, a genuinely broken one is visible for inspection, and the next
    // `pan restart` stops whatever holds the port anyway.
    const healthFailure = error instanceof Error ? error.message : String(error);
    // A spawned server that already exited (e.g. refused at config load) is
    // not "left running": say so, and drop the recovery label so a deploy does
    // not promote the build it was running (PAN-3899). An unknown pid, or a
    // liveness probe that could not decide, keeps the label: nothing proves
    // the spawn died.
    const spawnedPidAlive = opts.spawnedPidAlive
      ?? (async (pid: number) => !(await spawnedPidProvenDead(pid)));
    if (spawnedPid !== null && !(await spawnedPidAlive(spawnedPid))) {
      throw new StageError({
        stage: 'dashboard',
        reason: `${healthFailure}; the newly spawned dashboard (pid ${spawnedPid}) exited before it became healthy — `
          + `check ${logPath}`,
      });
    }
    throw new StageError({
      stage: 'dashboard',
      reason:
        `${healthFailure}; the newly spawned dashboard was LEFT RUNNING for inspection ` +
        `(it may still be booting — re-check ${config.dashboardApiPort ? `http://127.0.0.1:${config.dashboardApiPort}/api/health` : 'the health endpoint'} shortly)`,
      recovery: 'dashboard-left-running',
    });
  }
  return { ownershipVerified: spawnedPid !== null, spawnedPid };
}

async function restartCliproxyBody(
  cliproxy: {
    stopCliproxy: () => Promise<void>;
    startCliproxy: () => Promise<void>;
    isCliproxyRunning: () => Promise<boolean>;
    installCliproxy?: (force?: boolean) => Promise<void>;
  },
  opts: { verifyTimeoutMs?: number; force?: boolean } = {},
): Promise<void> {
  await cliproxy.stopCliproxy();
  // Small wait so the port releases before we re-bind.
  await sleep(200);

  if (opts.force) {
    if (!cliproxy.installCliproxy) {
      throw new StageError({
        stage: 'cliproxy',
        reason: 'force=true was requested but cliproxy module does not export installCliproxy',
      });
    }
    await cliproxy.installCliproxy(true);
  }

  await cliproxy.startCliproxy();

  const timeoutMs = opts.verifyTimeoutMs ?? 5000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await cliproxy.isCliproxyRunning()) return;
    await sleep(100);
  }
  throw new StageError({
    stage: 'cliproxy',
    reason: `CLIProxy did not come back up within ${timeoutMs}ms — check ${join(OVERDECK_HOME, 'cliproxy', 'cliproxy.log')}`,
  });
}

async function restartTraefikBody(config: PlatformConfig): Promise<void> {
  if (!config.traefikEnabled) {
    throw new StageError({
      stage: 'traefik',
      reason: 'Traefik is not enabled in config.toml',
    });
  }
  await stopTraefik(config);
  await startTraefik(config);
}

export function leavesDashboardRunning(err: unknown): boolean {
  return err instanceof StageError && err.failure.recovery === 'dashboard-left-running';
}

// ─── Stage-error guard ───────────────────────────────────────────────────────
//
// The restart and reload commands branch on `err instanceof StageError` to print
// `[stage] reason` and the recovery hint. These entry points keep that contract:
// any other throw from the body is re-wrapped as a StageError.

const stageErrorOf = (op: string) => (cause: unknown): StageError => {
  if (cause instanceof StageError) return cause;
  return new StageError({
    stage: 'dashboard',
    reason: `${op} failed: ${cause instanceof Error ? cause.message : String(cause)}`,
  });
};

async function asStage<T>(op: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (cause) {
    throw stageErrorOf(op)(cause);
  }
}

/** Stop the dashboard. Rejects only with {@link StageError}. */
export function stopDashboard(config: PlatformConfig, opts: DashboardStopOptions = {}): Promise<void> {
  return asStage('stopDashboard', () => stopDashboardBody(config, opts));
}

/** Poll the dashboard API until it is healthy. Rejects only with {@link StageError}. */
export function waitForDashboardHealth(
  apiPort: number,
  opts: {
    timeoutMs?: number;
    pollIntervalMs?: number;
    expectedIdentity?: { repoRoot: string; mode: 'primary' | 'peer' };
    expectedPid?: number;
    /** Ends the wait early with this error, asked before each poll. */
    pollFailure?: () => Promise<StageError | null>;
  } = {},
): Promise<void> {
  return asStage('waitForDashboardHealth', () => waitForDashboardHealthBody(apiPort, opts));
}

/** Start the Traefik container. Rejects only with {@link StageError}. `limitMs` ends a `docker` that hangs (PAN-7054). */
export function startTraefik(config: PlatformConfig, limitMs?: number): Promise<void> {
  return asStage('startTraefik', () => startTraefikBody(config, limitMs));
}

/** Restart the dashboard and wait for it to be healthy. Rejects only with {@link StageError}. */
export function restartDashboard(
  config: PlatformConfig,
  startDashboardFn: () => Promise<DashboardSpawnHandle | void> | DashboardSpawnHandle | void,
  opts: {
    healthTimeoutMs?: number;
    expectedIdentity?: { repoRoot: string; mode: 'primary' | 'peer' };
    eaddrinuseLogPath?: string;
    portOwnerProbe?: (port: number) => Promise<number[]>;
    pidDescriptor?: (pid: number) => Promise<string>;
    pidSurvivorProbe?: PidSurvivorProbe;
    spawnedPidAlive?: (pid: number) => Promise<boolean>;
    announceRestart?: DashboardStopOptions['announceRestart'];
  } = {},
): Promise<DashboardRestartResult> {
  return asStage('restartDashboard', () => restartDashboardBody(config, startDashboardFn, opts));
}

/**
 * Restart CLIProxy through the supplied async primitives and verify it comes back.
 * Rejects only with {@link StageError}.
 */
export function restartCliproxy(
  cliproxy: {
    stopCliproxy: () => Promise<void>;
    startCliproxy: () => Promise<void>;
    isCliproxyRunning: () => Promise<boolean>;
    installCliproxy?: (force?: boolean) => Promise<void>;
  },
  opts: { verifyTimeoutMs?: number; force?: boolean } = {},
): Promise<void> {
  return asStage('restartCliproxy', () => restartCliproxyBody(cliproxy, opts));
}

/** Restart the Traefik container. Rejects only with {@link StageError}. */
export function restartTraefik(config: PlatformConfig): Promise<void> {
  return asStage('restartTraefik', () => restartTraefikBody(config));
}
