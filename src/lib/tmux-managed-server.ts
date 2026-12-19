/**
 * The shared tmux server's preflight (PAN-1798), extracted from tmux.ts
 * (PAN-6441 FR-3).
 *
 * Before any `new-session`, Overdeck makes sure the server on the managed
 * socket lives in its own `overdeck-tmux-server` systemd user unit (never in
 * an agent's spawn scope), pins canonical HOME/OVERDECK_HOME in the server's
 * global env, and warns once per process when the live server was founded
 * dirty.
 *
 * Costs, per process:
 * - the founding diagnostic (`systemctl show` / `pgrep` plus two /proc reads)
 *   runs once, whether the server is clean or dirty;
 * - the global-env pins (six `tmux set-environment` calls) run at most once
 *   per 60 s per socket+home, and again right after a founding;
 * - the async variant never calls a sync subprocess, so `createSession` does
 *   not block the dashboard's event loop.
 * - every child (probe, pin, founding, pid lookup) is killed after 10 s
 *   (`BOUNDED_TMUX_CHILD`, PAN-6476); a `list-sessions` that times out rejects
 *   the preflight instead of founding a second server.
 *
 * tmux.ts re-exports the public symbols, so callers keep importing them from
 * there. This module imports nothing from tmux.ts.
 */

import { execFile, execFileSync } from 'child_process';
import { readFileSync } from 'fs';
import { readFile } from 'fs/promises';
import { homedir } from 'os';
import { join, resolve } from 'path';
import { promisify } from 'util';

import { DEFAULT_INSTANCE_NAME, managedInstanceName } from './instance-name.js';
import { getCanonicalOverdeckHome, getOverdeckHome } from './paths.js';

const execFileAsync = promisify(execFile);

export const MANAGED_TMUX_SERVER_UNIT = 'overdeck-tmux-server';
const SERVER_ALIVE_POLL_MS = 50;
const SERVER_ALIVE_TIMEOUT_MS = 5000;
/** How long a socket's global-env pins are trusted before the next spawn re-pins them. */
const SANITIZE_TTL_MS = 60_000;
/** PAN-6476: the longest one tmux preflight or leaf-read child may run. */
const TMUX_CHILD_TIMEOUT_MS = 10_000;
/**
 * PAN-6476: execFile options for a bounded tmux child. SIGKILL, because the tmux
 * client and procps `ps` catch SIGTERM, which then cannot end a killable kernel
 * wait; a child that outlives its timeout keeps its promise (and every
 * single-flight sharing it) pending.
 */
export const BOUNDED_TMUX_CHILD = { timeout: TMUX_CHILD_TIMEOUT_MS, killSignal: 'SIGKILL' } as const;

/** PAN-6476: true when Node killed the child (the timeout above), not when the command failed. */
function isTimeoutKill(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { killed?: unknown }).killed === true;
}
const DEFAULT_MANAGED_TMUX_SOCKET = DEFAULT_INSTANCE_NAME;
const TEST_ONLY_ENV_KEYS = ['OVERDECK_FRONTEND_DIR', 'OVERDECK_TEST_HOME_ROOT', 'OVERDECK_TEST_REAL_HOME', 'OVERDECK_TEST_POLL_MS'];

export function getManagedTmuxConfigPath(): string {
  return join(getOverdeckHome(), 'tmux', 'overdeck.tmux.conf');
}

/**
 * PAN-3673: a process whose OVERDECK_HOME is not the default home is a separate
 * Overdeck instance (an isolated verification dashboard, a scratch home). If it
 * drives the shared 'overdeck' socket, its PAN-1798 sanitizer pins race the real
 * stack's pins in the server global env, and whichever pinned last at the instant
 * of `new-session` wins — real sessions then capture the wrong OVERDECK_HOME
 * (PAN-3668 incident, 2026-08-13: the review orchestrator's app-server wrote its
 * socket under a /tmp home and the readiness check never saw it). Derive a
 * deterministic per-home socket instead so a non-default stack can never touch
 * the shared server. An explicit OVERDECK_TMUX_SOCKET_NAME still wins (per-test
 * isolation, PAN-1808).
 */
export function getManagedTmuxSocketName(): string {
  if (process.env.OVERDECK_TMUX_SOCKET_NAME) return process.env.OVERDECK_TMUX_SOCKET_NAME;
  return managedInstanceName();
}

/** The founding diagnostic ran in this process (clean or dirty): never again. */
let checkedManagedServerFounding = false;
/** The socket+home whose global env was last pinned, and when. */
let lastSanitized: { key: string; at: number } | null = null;
/** One founding at a time per process: concurrent async spawns share it. */
let foundingInFlight: Promise<void> | null = null;

/** @internal Reset the per-process preflight guards. Only for use in tests. */
export function _resetWarnedManagedServerDirtyForTest(): void {
  checkedManagedServerFounding = false;
  lastSanitized = null;
  foundingInFlight = null;
}

/** True when the managed-server preflight must not run (test runners, explicit opt-out). */
function preflightDisabled(): boolean {
  // PAN-1824: never run the managed-server founding under a test runner — it
  // targets the real user-level socket/unit (defeating per-test socket
  // isolation, PAN-1808) and on hosts where the server cannot come up it
  // burns SERVER_ALIVE_TIMEOUT_MS inside every createSession. Unit tests of
  // the preflight itself opt back in via the FORCE override.
  if (process.env.OVERDECK_TMUX_MANAGED_SERVER_FORCE === '1') return false;
  return process.env.OVERDECK_TMUX_NO_MANAGED_SERVER === '1' || Boolean(process.env.VITEST);
}

/** The HOME/OVERDECK_HOME the global env must carry on the current socket. */
function pinnedGlobalEnv(cleanEnv: NodeJS.ProcessEnv): { sock: string; HOME: string; OVERDECK_HOME: string } {
  const sock = getManagedTmuxSocketName();
  if (sock === DEFAULT_MANAGED_TMUX_SOCKET) {
    return { sock, HOME: homedir(), OVERDECK_HOME: getCanonicalOverdeckHome() };
  }
  return { sock, HOME: cleanEnv.HOME ?? homedir(), OVERDECK_HOME: getOverdeckHome() };
}

/** True when this socket+home was not pinned in the last 60 s; records the pin it allows. */
function shouldSanitizeNow(cleanEnv: NodeJS.ProcessEnv): boolean {
  const pinned = pinnedGlobalEnv(cleanEnv);
  const key = `${pinned.sock}|${pinned.HOME}|${pinned.OVERDECK_HOME}`;
  const now = Date.now();
  if (lastSanitized && lastSanitized.key === key && now - lastSanitized.at < SANITIZE_TTL_MS) return false;
  lastSanitized = { key, at: now };
  return true;
}

/** The global-env commands that pin canonical HOME/OVERDECK_HOME and strip test-only pollution. */
function sanitizeCommands(cleanEnv: NodeJS.ProcessEnv): string[][] {
  const pinned = pinnedGlobalEnv(cleanEnv);
  const callerOverdeckHome = getOverdeckHome();
  if (pinned.sock === DEFAULT_MANAGED_TMUX_SOCKET && resolve(callerOverdeckHome) !== resolve(pinned.OVERDECK_HOME)) {
    console.warn(
      `[tmux] WARNING (PAN-3671): refusing to pin non-canonical OVERDECK_HOME ` +
        `'${callerOverdeckHome}' on shared socket '${pinned.sock}'. Set ` +
        `OVERDECK_TMUX_SOCKET_NAME to isolate this Overdeck instance.`,
    );
  }
  return [
    // Pin the vars that, if wrong, break agent auth / overdeck-home resolution.
    ['-L', pinned.sock, 'set-environment', '-g', 'HOME', pinned.HOME],
    ['-L', pinned.sock, 'set-environment', '-g', 'OVERDECK_HOME', pinned.OVERDECK_HOME],
    // Strip test-only pollution that must never reach a real session.
    ...TEST_ONLY_ENV_KEYS.map((key) => ['-L', pinned.sock, 'set-environment', '-g', '-u', key]),
  ];
}

/**
 * PAN-1798: a tmux server founded implicitly by a client `new-session` (e.g. a
 * Playwright UAT, or any ad-hoc spawn that beats the managed founding to the
 * socket) captures that founding process's environment as the server's GLOBAL
 * environment. Every subsequent `new-session` inherits it — so a stray test's
 * `HOME=/tmp/pan-playwright-...` leaks into real conversation/agent sessions and
 * breaks Claude/Codex auth: they read a fresh `~/.claude.json` under the wrong
 * HOME and drop into the onboarding/login screen.
 *
 * Detecting this and only warning (the old behaviour) left the poison in place.
 * The preflight runs before every `new-session`, so it pins canonical
 * HOME/OVERDECK_HOME on the shared socket (at most once a minute, PAN-6441).
 * Isolated sockets instead get the caller's resolved values. Non-destructive:
 * existing sessions keep their captured env; only future sessions change.
 */
/** @internal Exported only for focused sanitizer tests. */
export function sanitizeManagedServerGlobalEnv(cleanEnv: NodeJS.ProcessEnv): void {
  for (const args of sanitizeCommands(cleanEnv)) {
    try {
      execFileSync('tmux', args, { stdio: 'ignore' });
    } catch {
      // tmux momentarily unavailable; the next createSession preflight retries.
    }
  }
}

async function sanitizeManagedServerGlobalEnvAsync(cleanEnv: NodeJS.ProcessEnv): Promise<void> {
  // Each failure is best-effort, as in the sync variant.
  await Promise.allSettled(sanitizeCommands(cleanEnv).map((args) => execFileAsync('tmux', args, BOUNDED_TMUX_CHILD)));
}

/**
 * True when a tmux server is already answering on the managed socket.
 * `list-sessions` exits 0 (possibly with empty output) on a live server and
 * fails with "no server running" / ENOENT when there is none.
 */
function isManagedServerAliveSync(): boolean {
  try {
    execFileSync('tmux', ['-L', getManagedTmuxSocketName(), 'list-sessions'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

/**
 * A probe killed at its timeout throws: a wedged server is not a missing one.
 */
async function isManagedServerAliveAsync(): Promise<boolean> {
  try {
    await execFileAsync('tmux', ['-L', getManagedTmuxSocketName(), 'list-sessions'], BOUNDED_TMUX_CHILD);
    return true;
  } catch (error) {
    // PAN-6476 D-4: a list-sessions that hangs means a wedged server, not a missing one.
    if (isTimeoutKill(error)) throw error;
    return false;
  }
}

function firstPid(output: string): number | undefined {
  for (const line of output.split('\n')) {
    const pid = Number.parseInt(line.trim(), 10);
    if (Number.isInteger(pid) && pid > 0) return pid;
  }
  return undefined;
}

const MAIN_PID_ARGS = ['--user', 'show', '--property=MainPID', '--value', MANAGED_TMUX_SERVER_UNIT];
const pgrepArgs = (): string[] => ['-f', `tmux -L ${getManagedTmuxSocketName()}`];

/**
 * PAN-1798: locate the shared tmux server PID. Prefer the dedicated unit's
 * MainPID when we manage it; fall back to pgrep so the founder guard still
 * fires on pre-fix or manually-founded servers.
 */
export function findManagedServerPid(): number | undefined {
  const quiet = { encoding: 'utf-8' as const, stdio: ['ignore', 'pipe', 'ignore'] as ['ignore', 'pipe', 'ignore'] };
  try {
    const mainPid = firstPid(execFileSync('systemctl', MAIN_PID_ARGS, quiet));
    if (mainPid !== undefined) return mainPid;
  } catch {
    // Unit not loaded or systemctl unavailable — fall through.
  }
  try {
    return firstPid(execFileSync('pgrep', pgrepArgs(), quiet));
  } catch {
    return undefined; // pgrep unavailable or no match.
  }
}

async function findManagedServerPidNoBlock(): Promise<number | undefined> {
  for (const [file, args] of [['systemctl', MAIN_PID_ARGS], ['pgrep', pgrepArgs()]] as const) {
    try {
      const out = await execFileAsync(file, [...args], { encoding: 'utf-8', ...BOUNDED_TMUX_CHILD });
      const pid = firstPid(String(out?.stdout ?? ''));
      if (pid !== undefined) return pid;
    } catch {
      // Unit not loaded, tool unavailable, or no match — try the next source.
    }
  }
  return undefined;
}

/**
 * PAN-1798: warn if the live shared server is still stuck inside a per-spawn
 * scope (servers founded before this fix, or by manual tmux use). Never auto-
 * restart — the operator must decide when to migrate off the live founder.
 */
function warnIfSpawnScope(pid: number, cgroup: string): void {
  if (!cgroup.includes('tmux-spawn-')) return;
  console.warn(
    `[tmux] WARNING (PAN-1798): shared tmux server PID ${pid} lives in a per-spawn scope. ` +
      `Cgroup: ${cgroup.trim().replace(/\n/g, ' ')}. ` +
      `Killing the founding session/agent may destroy the entire shared server. ` +
      `Restart Overdeck to migrate to the dedicated unit '${MANAGED_TMUX_SERVER_UNIT}'.`,
  );
}

/**
 * PAN-1798: warn if the live shared server was founded implicitly by a client
 * `new-session` rather than by the dedicated `start-server` founding. A dirty
 * cmdline embeds the founding session name, so any cmdline-match teardown
 * (pkill -f, pgrep -f) can hit the server itself. Never auto-restart.
 */
function warnIfDirtyCmdline(pid: number, rawCmdline: string): void {
  const cmdline = rawCmdline.replace(/\0/g, ' ').trim();
  // A clean dedicated founding looks like `tmux -L overdeck -f ... start-server`.
  // Any `new-session` in the server argv means a client founded the server.
  if (!cmdline.includes('new-session')) return;
  console.warn(
    `[tmux] WARNING (PAN-1798): shared tmux server PID ${pid} has a dirty cmdline ` +
      `founded by a client new-session: ${cmdline.slice(0, 240)}. ` +
      `Conversation/agent teardown that matches cmdlines may destroy the entire shared server. ` +
      `Restart Overdeck to migrate to the dedicated unit '${MANAGED_TMUX_SERVER_UNIT}'.`,
  );
}

function readProcSync(pid: number, file: 'cgroup' | 'cmdline'): string {
  try {
    return readFileSync(`/proc/${pid}/${file}`, 'utf-8');
  } catch {
    return '';
  }
}

async function readProcAsync(pid: number, file: 'cgroup' | 'cmdline'): Promise<string> {
  try {
    return await readFile(`/proc/${pid}/${file}`, 'utf-8');
  } catch {
    return '';
  }
}

/** The once-per-process founding diagnostic on a live server (PAN-6441: once even when clean). */
function checkFoundingOnceSync(): void {
  if (checkedManagedServerFounding) return;
  checkedManagedServerFounding = true;
  const pid = findManagedServerPid();
  if (pid === undefined) return;
  warnIfSpawnScope(pid, readProcSync(pid, 'cgroup'));
  warnIfDirtyCmdline(pid, readProcSync(pid, 'cmdline'));
}

async function checkFoundingOnceAsync(): Promise<void> {
  if (checkedManagedServerFounding) return;
  checkedManagedServerFounding = true;
  const pid = await findManagedServerPidNoBlock();
  if (pid === undefined) return;
  const [cgroup, cmdline] = await Promise.all([readProcAsync(pid, 'cgroup'), readProcAsync(pid, 'cmdline')]);
  warnIfSpawnScope(pid, cgroup);
  warnIfDirtyCmdline(pid, cmdline);
}

/** The founding commands, in fallback order: the dedicated unit, then setsid, then plain tmux. */
function foundingPlan(): { useManagedUnit: boolean; systemdRun: string[]; tmuxArgs: string[] } {
  const tmuxArgs = ['-L', getManagedTmuxSocketName(), '-f', getManagedTmuxConfigPath(), 'start-server'];
  return {
    // PAN-3673: only the default socket may use the dedicated systemd unit — a
    // derived (per-home) socket must never take over 'overdeck-tmux-server'.
    useManagedUnit: getManagedTmuxSocketName() === DEFAULT_MANAGED_TMUX_SOCKET,
    systemdRun: [
      // start-server daemonizes, so the unit must be Type=forking: under the
      // default Type=simple the founding client's exit deactivates the unit and
      // the cgroup kill murders the forked server (PAN-1798, 5 dead foundings/boot).
      '--user', '--unit', MANAGED_TMUX_SERVER_UNIT, '--collect', '--quiet', '--service-type=forking',
      // PAN-2500 kernel-oom-net: deprioritize the tmux server for systemd-oomd
      // so a memory-governor miss degrades gracefully instead of wiping every
      // agent process at once (#2390).
      '--property=ManagedOOMPreference=avoid',
      // 2026-08-04 kernel OOM: a 41GB agent-spawned python was OOM-killed and
      // systemd's default OOMPolicy=stop then FAILED the whole unit — the tmux
      // server and every agent/conversation session died with it. continue =
      // the guilty child dies, the server and every other session survive.
      '--property=OOMPolicy=continue',
      'tmux', ...tmuxArgs,
    ],
    tmuxArgs,
  };
}

function warnNoSystemdScope(): void {
  console.warn(
    `[tmux] WARNING (PAN-1798): could not start '${MANAGED_TMUX_SERVER_UNIT}' via systemd-run. ` +
      `Shared tmux server is running without systemd scope isolation; ` +
      `killing the founding process tree may still destroy the server.`,
  );
}

/**
 * PAN-1798: ensure the shared tmux server is running in a dedicated, long-lived
 * systemd user service — never inside an agent/conversation spawn scope. The
 * service is created on demand; once running it outlives every client on the
 * socket so `pan kill` of any agent cannot take down the fleet.
 *
 * Must be invoked before any `new-session` and at `pan up` time. Waits for the
 * socket to answer before returning. Sync: only sync CLI paths may call it.
 */
export function ensureOverdeckTmuxServerSync(cleanEnv: NodeJS.ProcessEnv): void {
  if (preflightDisabled()) return;

  if (isManagedServerAliveSync()) {
    // PAN-1798: repair a poisoned global environment so new sessions spawn clean,
    // even on a server founded by a stray client `new-session`.
    if (shouldSanitizeNow(cleanEnv)) sanitizeManagedServerGlobalEnv(cleanEnv);
    // Surface the dirty-founding teardown hazard once per process (not per spawn).
    checkFoundingOnceSync();
    return;
  }

  const plan = foundingPlan();
  lastSanitized = null; // a new server's global env has never been pinned
  let startedBySystemd = false;
  if (plan.useManagedUnit) {
    try {
      execFileSync('systemd-run', plan.systemdRun, { stdio: 'ignore', env: cleanEnv });
      startedBySystemd = true;
    } catch {
      startedBySystemd = false;
    }
  }

  if (!startedBySystemd) {
    // No systemd (macOS / non-systemd Linux) — daemonize with setsid so the
    // server is not a child of the spawning process tree. If setsid is absent,
    // a plain start-server is still better than no server.
    let daemonized = false;
    try {
      execFileSync('setsid', ['tmux', ...plan.tmuxArgs], { stdio: 'ignore', env: cleanEnv });
      daemonized = true;
    } catch {
      // setsid unavailable.
    }
    if (!daemonized) {
      execFileSync('tmux', plan.tmuxArgs, { stdio: 'ignore', env: cleanEnv });
    }
    // Derived sockets (PAN-3673) never attempt the unit, so don't warn as if it failed.
    if (plan.useManagedUnit) warnNoSystemdScope();
  }

  const deadline = Date.now() + SERVER_ALIVE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (isManagedServerAliveSync()) {
      const pid = findManagedServerPid();
      if (pid !== undefined) warnIfSpawnScope(pid, readProcSync(pid, 'cgroup'));
      return;
    }
    try {
      execFileSync('sleep', [String(SERVER_ALIVE_POLL_MS / 1000)], { stdio: 'ignore' });
    } catch {
      // sleep unavailable — busy-spin briefly.
    }
  }
}

async function foundManagedServerAsync(cleanEnv: NodeJS.ProcessEnv): Promise<void> {
  const plan = foundingPlan();
  lastSanitized = null; // a new server's global env has never been pinned
  let startedBySystemd = false;
  if (plan.useManagedUnit) {
    try {
      await execFileAsync('systemd-run', plan.systemdRun, { env: cleanEnv, ...BOUNDED_TMUX_CHILD });
      startedBySystemd = true;
    } catch {
      startedBySystemd = false;
    }
  }

  if (!startedBySystemd) {
    try {
      await execFileAsync('setsid', ['tmux', ...plan.tmuxArgs], { env: cleanEnv, ...BOUNDED_TMUX_CHILD });
    } catch {
      // setsid unavailable: a plain start-server is still better than no server.
      await execFileAsync('tmux', plan.tmuxArgs, { env: cleanEnv, ...BOUNDED_TMUX_CHILD });
    }
    if (plan.useManagedUnit) warnNoSystemdScope();
  }

  const deadline = Date.now() + SERVER_ALIVE_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (await isManagedServerAliveAsync()) {
      const pid = await findManagedServerPidNoBlock();
      if (pid !== undefined) warnIfSpawnScope(pid, await readProcAsync(pid, 'cgroup'));
      return;
    }
    await new Promise((resolveTimer) => setTimeout(resolveTimer, SERVER_ALIVE_POLL_MS));
  }
}

/**
 * Async variant of {@link ensureOverdeckTmuxServerSync} for server-reachable
 * spawn paths (PAN-6441 FR-3): every probe, pin and founding step runs through
 * `execFile` and timers, never a sync subprocess. Concurrent callers in one
 * process share one founding.
 */
export async function ensureOverdeckTmuxServerAsync(cleanEnv: NodeJS.ProcessEnv): Promise<void> {
  if (preflightDisabled()) return;

  if (await isManagedServerAliveAsync()) {
    if (shouldSanitizeNow(cleanEnv)) await sanitizeManagedServerGlobalEnvAsync(cleanEnv);
    await checkFoundingOnceAsync();
    return;
  }

  if (!foundingInFlight) {
    const run = foundManagedServerAsync(cleanEnv).finally(() => {
      if (foundingInFlight === run) foundingInFlight = null;
    });
    foundingInFlight = run;
  }
  await foundingInFlight;
}
