/**
 * The Herdr session server for this Overdeck home (PAN-3956 W7, D6).
 *
 * One headless `herdr --session <session> server` per Overdeck home. For the
 * default home on a systemd host it runs as the user unit
 * `overdeck-herdr.service`. Any other home gets a boot-persistent unit only
 * with `OVERDECK_HERDR_PERSISTENT_UNIT=1`: a throwaway `OVERDECK_HOME` must
 * never leave a server that starts at every login. Everywhere else the server
 * is spawned fully detached (own session, re-parented away from the caller)
 * with its output in `~/.overdeck/logs/herdr-<session>.log`.
 *
 * Nothing here ever stops or restarts a server: a restart closes every agent
 * pane. A server that is already running is left alone — the unit is only
 * installed and enabled so a reboot brings it back. A server that does not
 * answer is started only when `probeHerdrServer` proves there is none
 * (PAN-7052): a slow one is waited for, never given a twin.
 */

import { spawn } from 'node:child_process';
import { mkdir, open } from 'node:fs/promises';
import { access } from 'node:fs/promises';
import { dirname, join } from 'node:path';

import { withoutGitRepoExecGuard } from '../git-repo-exec-guard.js';
import { getOverdeckHome } from '../paths.js';
import { DEFAULT_HERDR_SESSION_NAME } from '../terminal-backends/select.js';
import { probeHerdrServer, type HerdrServerProbe } from './server-probe.js';
import { defaultHerdrExec, readHerdrStatus, type HerdrExec } from './status.js';

const HERDR_SERVER_WAIT_MS = 10_000;
const HERDR_SERVER_POLL_MS = 250;

/** `overdeck-herdr.service` for the default home. */
export function herdrUnitName(session: string): string {
  return `${session}-herdr.service`;
}

/**
 * One ExecStart word. Quotes and backslashes are escaped; `%` (specifiers)
 * and `$` (variable expansion) are doubled so an odd install path is taken
 * literally.
 */
function systemdQuote(value: string): string {
  const escaped = value
    .replaceAll('\\', '\\\\')
    .replaceAll('"', '\\"')
    .replaceAll('%', '%%')
    .replaceAll('$', '$$$$');
  return `"${escaped}"`;
}

/**
 * Whether this session's server gets a boot-persistent user unit: the default
 * home always, any other home only on explicit opt-in
 * (`OVERDECK_HERDR_PERSISTENT_UNIT=1`). PAN-3956 review finding 6.
 */
export function herdrPersistentUnitWanted(
  session: string,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return session === DEFAULT_HERDR_SESSION_NAME || env.OVERDECK_HERDR_PERSISTENT_UNIT === '1';
}

/** An Environment= word: `%` is doubled (specifiers); `$` is not expanded there. */
function environmentQuote(value: string): string {
  return `"${value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('%', '%%')}"`;
}

/**
 * The unit text. Matches the hand-written host unit except for the quoted
 * absolute ExecStart and the two OOM properties. When the operator set
 * `HERDR_CONFIG_PATH`, the unit carries it (absolute), so the server reads the
 * file Overdeck edits.
 *
 * Every agent pane lives in this unit's cgroup. Under systemd's default
 * `OOMPolicy=stop`, one OOM-killed pane process stops the whole unit and
 * `KillMode=control-group` then kills every pane: on 2026-11-06 the kernel
 * killed one 660 MB OBS browser process started from a pane and every
 * conversation in every project died with it. `continue` lets only the killed
 * process die. `ManagedOOMPreference=avoid` asks systemd-oomd to pick other
 * cgroups first. Same fix as the tmux server unit (PAN-3539).
 */
export function renderHerdrUnit(binary: string, session: string, configPath?: string): string {
  return [
    '[Unit]',
    `Description=Herdr headless server for Overdeck (session: ${session})`,
    '',
    '[Service]',
    ...(configPath ? [`Environment=${environmentQuote(`HERDR_CONFIG_PATH=${configPath}`)}`] : []),
    `ExecStart=${systemdQuote(binary)} --session ${session} server`,
    'OOMPolicy=continue',
    'ManagedOOMPreference=avoid',
    'Restart=on-failure',
    'RestartSec=3',
    '',
    '[Install]',
    'WantedBy=default.target',
    '',
  ].join('\n');
}

/** The systemd surface `ensureHerdrServer` needs — install, enable, query. No stop, no restart. */
export interface HerdrSystemd {
  available(): Promise<boolean>;
  installUserUnit(unitName: string, unitText: string): Promise<{ path: string; written: boolean }>;
  /** `systemctl --user enable` — start at login/boot, starts nothing now. */
  enableUserUnit(unitName: string): Promise<void>;
  /** `systemctl --user enable --now` — starts an inactive unit, never restarts an active one. */
  enableUserUnitNow(unitName: string): Promise<void>;
  isUserUnitActive(unitName: string): Promise<boolean>;
}

async function defaultSystemd(): Promise<HerdrSystemd> {
  const systemd = await import('../systemd.js');
  return {
    available: systemd.systemdUserAvailable,
    installUserUnit: (name, text) => systemd.installUserUnit(name, text),
    enableUserUnit: systemd.enableUserUnit,
    enableUserUnitNow: systemd.enableUserUnitNow,
    isUserUnitActive: systemd.isUserUnitActive,
  };
}

/** Log file for a detached (non-systemd) session server. */
function herdrServerLogPath(session: string, overdeckHome: string = getOverdeckHome()): string {
  return join(overdeckHome, 'logs', `herdr-${session}.log`);
}

/** Variables only the dashboard or the desktop app may see; an agent pane must not inherit them. */
const DASHBOARD_ONLY_ENV = [
  'ELECTRON_RUN_AS_NODE',
  'OVERDECK_MODE',
  'OVERDECK_AUTH_TOKEN',
  'OVERDECK_DESKTOP_BROWSER_EVENTS_FD',
  'OVERDECK_DESKTOP_BROWSER_COMMANDS_FD',
  // A dev server in a pane would otherwise try to bind the dashboard's own port (PAN-7052).
  'PORT',
  'API_PORT',
  'DASHBOARD_PORT',
  'DASHBOARD_URL',
];

/**
 * The environment of a detached server, and so of every pane in it (PAN-6557): the caller's, without
 * the dashboard's git guard and private variables. Provider API keys stay, as `pan up` passes them.
 */
export function herdrServerEnv(base: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = withoutGitRepoExecGuard({ ...base });
  for (const key of DASHBOARD_ONLY_ENV) delete env[key];
  return env;
}

/**
 * Start the server so nothing that stops the caller can stop it. `detached`
 * gives the intermediate `sh` a new session and process group; `sh` then
 * backgrounds the server and exits at once, so the server is re-parented to
 * init (or the nearest subreaper) and is never a child of the dashboard, the
 * supervisor or `pan`. Stopping or restarting any of those leaves Herdr and
 * every agent pane alone (PAN-3956 review finding 7).
 *
 * Windows has no `/bin/sh` and needs none: `detached` alone keeps the server out
 * of the job object that ends the other children of a Node process. There
 * `configPath` names the config file of Overdeck's own server (PAN-531).
 */
export async function defaultSpawnDetached(
  binary: string,
  args: readonly string[],
  logPath: string,
  spawnImpl: typeof spawn = spawn,
  options: { readonly configPath?: string; readonly platform?: NodeJS.Platform } = {},
): Promise<void> {
  await mkdir(dirname(logPath), { recursive: true });
  const log = await open(logPath, 'a');
  try {
    const env = herdrServerEnv();
    const child = (options.platform ?? process.platform) === 'win32'
      ? spawnImpl(binary, [...args], {
          detached: true,
          windowsHide: true,
          stdio: ['ignore', log.fd, log.fd],
          env: { ...env, ...(options.configPath ? { HERDR_CONFIG_PATH: options.configPath } : {}) },
        })
      : spawnImpl('/bin/sh', ['-c', '"$0" "$@" </dev/null &', binary, ...args], {
          detached: true,
          stdio: ['ignore', log.fd, log.fd],
          env,
        });
    child.on('error', () => { /* surfaced by the socket wait */ });
    child.unref();
  } finally {
    await log.close();
  }
}

async function defaultExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

export interface EnsureHerdrServerDeps {
  readonly binary: string;
  readonly session: string;
  readonly socket: string;
  readonly exec?: HerdrExec;
  readonly systemd?: HerdrSystemd;
  readonly spawnDetached?: (binary: string, args: readonly string[], logPath: string) => Promise<void>;
  readonly exists?: (path: string) => Promise<boolean>;
  /** Is there a server at all? Defaults to `probeHerdrServer`. */
  readonly probeServer?: (target: { session: string; socket: string }) => Promise<HerdrServerProbe>;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
  readonly logPath?: string;
  /** Install and enable a boot-persistent unit. Defaults to `herdrPersistentUnitWanted(session)`. */
  readonly persistentUnit?: boolean;
  /** Absolute `HERDR_CONFIG_PATH`: for the unit when the operator set one, for the server always on Windows. */
  readonly configPathEnv?: string;
}

export interface EnsureHerdrServerResult {
  readonly running: boolean;
  readonly managedBy?: 'systemd' | 'detached' | 'already-running';
  readonly unit?: string;
  readonly reason?: string;
  /** Unit upkeep that failed while the server itself is fine. */
  readonly warning?: string;
}

/**
 * Make sure this home's session server is running. Never stops or restarts
 * one. Waits up to 10 s for the socket to answer after starting it.
 */
export async function ensureHerdrServer(deps: EnsureHerdrServerDeps): Promise<EnsureHerdrServerResult> {
  const exec = deps.exec ?? defaultHerdrExec;
  const exists = deps.exists ?? defaultExists;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = deps.now ?? Date.now;
  const systemd = deps.systemd ?? (await defaultSystemd());
  const unit = herdrUnitName(deps.session);
  const serverArgs = ['--session', deps.session, 'server'] as const;

  const answering = async (): Promise<boolean> =>
    (await exists(deps.socket)) && (await readHerdrStatus(deps.binary, deps.session, exec))?.server.running === true;

  const persistent = deps.persistentUnit ?? herdrPersistentUnitWanted(deps.session);
  const onSystemd = persistent && (await systemd.available().catch(() => false));

  // A server this call did not start: keep the unit current and enabled so a
  // reboot brings it back — plain `enable`, because a server started outside the
  // unit must not get a twin. Upkeep failures are warnings: the server runs.
  const alreadyRunning = async (): Promise<EnsureHerdrServerResult> => {
    if (!onSystemd) return { running: true, managedBy: 'already-running' };
    try {
      await systemd.installUserUnit(unit, renderHerdrUnit(deps.binary, deps.session, deps.configPathEnv));
      await systemd.enableUserUnit(unit);
    } catch (error) {
      return {
        running: true,
        managedBy: 'already-running',
        unit,
        warning: `Could not refresh or enable ${unit}: ${error instanceof Error ? error.message : String(error)}; `
          + 'the running server is unaffected, but it may not come back after a reboot',
      };
    }
    return { running: true, managedBy: 'already-running', unit };
  };
  if (await answering()) return alreadyRunning();

  // `herdr status` also reads "not running" when a loaded server misses its deadline.
  const probe = await (deps.probeServer ?? probeHerdrServer)({ session: deps.session, socket: deps.socket });
  let managedBy: 'systemd' | 'detached' | undefined;
  if (probe.state !== 'dead') {
    managedBy = undefined;
  } else if (onSystemd) {
    await systemd.installUserUnit(unit, renderHerdrUnit(deps.binary, deps.session, deps.configPathEnv));
    await systemd.enableUserUnitNow(unit);
    managedBy = 'systemd';
  } else {
    const spawnDetached = deps.spawnDetached
      ?? ((binary, args, logPath) => defaultSpawnDetached(binary, args, logPath, spawn, { configPath: deps.configPathEnv }));
    await spawnDetached(
      deps.binary,
      serverArgs,
      deps.logPath ?? herdrServerLogPath(deps.session),
    );
    managedBy = 'detached';
  }

  const deadline = now() + HERDR_SERVER_WAIT_MS;
  while (now() < deadline) {
    await sleep(HERDR_SERVER_POLL_MS);
    if (await answering()) {
      if (managedBy === undefined) return alreadyRunning();
      return { running: true, managedBy, ...(managedBy === 'systemd' ? { unit } : {}) };
    }
  }
  if (managedBy === undefined) {
    return {
      running: false,
      reason: `the '${deps.session}' session server did not answer within ${HERDR_SERVER_WAIT_MS / 1000}s, and no second `
        + `one was started because it may still be alive: ${probe.detail}`,
    };
  }
  return {
    running: false,
    managedBy,
    ...(managedBy === 'systemd' ? { unit } : {}),
    reason: `session socket did not appear within ${HERDR_SERVER_WAIT_MS / 1000}s`,
  };
}
