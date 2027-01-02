import { exitCli } from '../exit.js';
/**
 * `pan restart` — scoped restart with explicit dependency isolation.
 *
 * Scopes:
 *   pan restart                    (default: --dashboard)
 *   pan restart --dashboard        Restart only the dashboard. Leaves CLIProxy
 *                                  and Traefik untouched. This is the
 *                                  fix for the "restart killed my CLIProxy"
 *                                  failure mode.
 *   pan restart --cliproxy         Restart only CLIProxy.
 *   pan restart --traefik          Restart only Traefik.
 *   pan restart --full             Stop and restart the whole stack, and start
 *                                  Herdr when it is down. Ends within set limits
 *                                  (./restart-full.ts, PAN-7054).
 *
 * Each stage is health-gated. On failure, the command exits non-zero with a
 * `[stage] reason` message. A failed dashboard restart leaves shared sidecars
 * (CLIProxy, Traefik) running — recovery beats coupling.
 */

import chalk from 'chalk';
import { execFileSync, spawn } from 'child_process';
import { dirname, join, parse, posix, resolve, sep, win32 } from 'path';
import { fileURLToPath } from 'url';
import { existsSync, mkdirSync } from 'fs';
import {
  isNonPrimaryCheckoutRoot,
  isWorkspaceRepoRoot,
  primaryRootFromLinkedWorktree,
} from '../../dashboard/server/identity.js';

import { acquireRestartLock, readRestartLockHolder, type RestartLockHandle } from '../../lib/restart-lock.js';
import {
  approveRestartGate,
  claimRestartGate,
  registerRestartGateRequest,
  restartGateRequesterId,
  waitForRestartApproval,
  RESTART_GATE_CLAIMED_ENV,
} from '../../lib/restart-gate-client.js';
import { writeRestartStatus, type RestartPhase } from '../../lib/restart-status.js';
import {
  ensureHerdrForFullRestart,
  FULL_RESTART_APPROVAL_LIMIT_MS,
  FULL_RESTART_STAGE_LIMIT_MS,
  recordFullRestartInterrupts,
  recordFullRestartNotStarted,
  runRestartStage,
  SUBPROCESS_MARGIN_MS,
  StageTimeoutError,
} from './restart-full.js';
import { refuseIfRestartHeld } from './restart-hold.js';
import {
  applyBootGateEnv,
  formatBootGateState,
  resolveBootGates,
  writeBootGateEnv,
  type BootGateOptions,
  type BootGateState,
} from '../../lib/boot-gates.js';
import { loadConfigSync } from '../../lib/config-yaml/load.js';
import { readActiveDashboardBundle, type ActiveDashboardBundle } from '../../lib/deploy/active-dashboard-bundle.js';
import { dashboardServerBootFailure } from '../../lib/deploy/dashboard-bundle-integrity.js';
import { dashboardCopyWorkingDirectory } from '../../lib/deploy/dashboard-copy.js';
import { SERVER_MALLOC_ENV } from '../../lib/server-malloc-env.js';

import {
  DASHBOARD_LOG_FILE,
  openDashboardLogStdio,
  readPlatformConfig,
  restartDashboard,
  restartCliproxy,
  restartTraefik,
  startTraefik,
  stopTraefik,
  StageError,
  waitForDashboardHealth,
  stopDashboard,
  parseHealthTimeoutMs,
  type DashboardSpawnHandle,
  type PlatformConfig,
} from '../../lib/platform-lifecycle.js';
import { announceDashboardRestart } from '../../lib/dashboard-restart-notice.js';

export interface RestartOptions {
  dashboard?: boolean;
  cliproxy?: boolean;
  traefik?: boolean;
  full?: boolean;
  force?: boolean;
  healthTimeout?: string;
  deacon?: boolean;
  resume?: boolean;
  noResume?: boolean;
  now?: boolean;
}

async function resolveScope(options: RestartOptions): Promise<'dashboard' | 'cliproxy' | 'traefik' | 'full'> {
  const flags = [
    options.dashboard && 'dashboard',
    options.cliproxy && 'cliproxy',
    options.traefik && 'traefik',
    options.full && 'full',
  ].filter(Boolean) as string[];
  if (flags.length > 1) {
    console.error(chalk.red(`Error: --${flags.join(' and --')} are mutually exclusive`));
    return exitCli(2);
  }
  return (flags[0] as any) || 'dashboard';
}

export function resolveGitRepoRoot(cwd: string): string | null {
  let candidate = resolve(cwd);
  const filesystemRoot = parse(candidate).root;
  while (true) {
    if (existsSync(join(candidate, '.git'))) return candidate;
    if (candidate === filesystemRoot) return null;
    candidate = dirname(candidate);
  }
}

export function refuseNonPrimaryDashboardCwd(cwd: string, verb: string): boolean {
  if (existsSync('/.dockerenv')) return false;

  const repoRoot = resolveGitRepoRoot(cwd);
  if (!repoRoot) return false;

  const isWorkspace = isWorkspaceRepoRoot(repoRoot);
  if (!isNonPrimaryCheckoutRoot(repoRoot)) return false;

  const primaryRepoRoot = primaryRootFromLinkedWorktree(repoRoot) ??
    (isWorkspace ? dirname(dirname(repoRoot)) : null);
  const primaryGuidance = primaryRepoRoot
    ? ` Run this command from the primary checkout at ${primaryRepoRoot}.`
    : '';
  console.error(chalk.red(
    `Refusing to ${verb} the host dashboard from non-primary checkout ${repoRoot}.${primaryGuidance}`,
  ));
  process.exitCode = 2;
  return true;
}

function resolveNode22(): string {
  // ensureCompatibleNode() relaunches the CLI under a Node >= 22.16 before any
  // command runs, so process.execPath is a guaranteed-compatible, portable Node
  // binary — reuse it rather than re-resolving the old default `node` via PATH.
  return process.execPath;
}

type DashboardBundleCandidate = {
  path: string;
  preferred: boolean;
};

function dashboardBundleCandidates(): DashboardBundleCandidate[] {
  const currentDir = dirname(fileURLToPath(import.meta.url));
  return [
    {
      // Code-split CLI chunk living directly in dist/ (tsdown chunk layout can
      // place this module at dist/<chunk>.js — PAN-2820: all relative-parent
      // candidates missed and pan restart stopped the server then failed to
      // respawn it).
      path: join(currentDir, 'dashboard', 'server.js'),
      preferred: currentDir.endsWith(sep + 'dist'),
    },
    {
      path: join(currentDir, '..', 'dashboard', 'server.js'),
      preferred: currentDir.endsWith(join('dist', 'cli')),
    },
    {
      path: join(currentDir, '..', '..', '..', 'dist', 'dashboard', 'server.js'),
      preferred: currentDir.endsWith(join('src', 'cli', 'commands')),
    },
    {
      path: join(currentDir, '..', '..', 'dashboard', 'server.js'),
      preferred: currentDir.endsWith(join('dist', 'cli', 'commands')),
    },
  ];
}

function uniqueBundleCandidates(): DashboardBundleCandidate[] {
  const seen = new Set<string>();
  return dashboardBundleCandidates().filter((candidate) => {
    if (seen.has(candidate.path)) return false;
    seen.add(candidate.path);
    return true;
  });
}

/** Last active-bundle rejection reported, so repeated probes warn only once. */
let warnedActiveBundleFailure: string | null = null;

/**
 * The active `pan reload` deployment, but only when it can still boot.
 *
 * PAN-3264: the marker's existence check passed while the generation's
 * node_modules had gone dangling underneath the running server, so restart
 * relaunched a tree that died on ERR_MODULE_NOT_FOUND — indefinitely, with no
 * supported way out. Rejecting an unbootable deployment falls back to this
 * checkout's own build, which `activateDashboardDeployment()` keeps as a copy of
 * the same commit and which resolves against the primary checkout's complete
 * node_modules, so a restart recovers on its own.
 */
function usableActiveDashboardBundle(): ActiveDashboardBundle | null {
  const activeBundle = readActiveDashboardBundle();
  if (!activeBundle) return null;

  const failure = dashboardServerBootFailure(activeBundle.serverPath);
  if (!failure) {
    warnedActiveBundleFailure = null;
    return activeBundle;
  }
  if (warnedActiveBundleFailure !== failure) {
    warnedActiveBundleFailure = failure;
    console.warn(chalk.yellow(
      `[dashboard] Ignoring the active deployment — ${failure}. Falling back to this checkout's build.`,
    ));
  }
  return null;
}

export function resolveBundledServerPath(): string {
  const activeBundle = usableActiveDashboardBundle();
  if (activeBundle) return activeBundle.serverPath;

  const candidates = uniqueBundleCandidates();
  return candidates.find(candidate => existsSync(candidate.path))?.path
    ?? candidates.find(candidate => candidate.preferred)?.path
    ?? candidates[0].path;
}

export function resolvePrimaryDashboardIdentity(): { repoRoot: string; mode: 'primary' } {
  const activeBundle = usableActiveDashboardBundle();
  return {
    // PAN-7119 D-5: every dashboard copy has one identity, whatever its version.
    repoRoot: activeBundle?.repoRoot
      ?? dashboardCopyWorkingDirectory()
      ?? resolve(resolveBundledServerPath(), '..', '..', '..'),
    mode: 'primary',
  };
}

function searchedBundlePaths(): string[] {
  return uniqueBundleCandidates().map(candidate => candidate.path);
}

// PAN-2989: the dashboard server is not an agent — never let it inherit the
// spawner's identity. Deploy-patrol exports OVERDECK_AGENT_ID=deploy-patrol on
// its `pan reload` child (deploy-patrol.ts:76); the restarted server inherited
// it and every record-lock owner string lied. Preserve the inherited identity
// under a dedicated var for the PAN-2322 port-override guard, which
// legitimately needs to know WHO spawned us.
const RESTART_INVOCATION_ENV = [
  'OVERDECK_SKIP_SUPERVISOR_CYCLE',
  'OVERDECK_RESTART_LOCK_HELD',
  'OVERDECK_RESTART_INITIATOR',
  RESTART_GATE_CLAIMED_ENV,
] as const;

export function scrubAgentIdentityFromDashboardEnv(env: NodeJS.ProcessEnv, platform: NodeJS.Platform = process.platform): void {
  if (env.OVERDECK_AGENT_ID !== undefined) {
    env.OVERDECK_DASHBOARD_SPAWNED_BY = env.OVERDECK_AGENT_ID;
  }
  delete env.OVERDECK_AGENT_ID;
  delete env.OVERDECK_ISSUE_ID;
  delete env.OVERDECK_SESSION_TYPE;
  // PAN-5729: these mark one restart invocation (the supervisor watchdog sets
  // the first three on the `pan restart` it spawns). A dashboard that kept
  // them would hand them to every `pan reload` or `pan restart` it starts
  // later: the reload would skip the supervisor restart, and the restart would
  // skip the restart lock and the operator gate.
  for (const name of RESTART_INVOCATION_ENV) delete env[name];
  // An agent-launched restart inherits the launcher's git-guard shim dir on
  // PATH; a dashboard running behind that shim has every `git stash`/`git
  // rebase` it issues rejected (the 2026-07-26 workspaces-route GitError storm).
  // `env` is a copy, and in a copy Windows' own spelling `Path` is another key than `PATH`.
  for (const key of Object.keys(env).filter(name => name === 'PATH' || (platform === 'win32' && name.toUpperCase() === 'PATH'))) {
    const { delimiter } = platform === 'win32' ? win32 : posix;
    env[key] = env[key]?.split(delimiter).filter(segment => !/[\\/]git-guard$/.test(segment)).join(delimiter);
  }
}

export type SystemctlRunner = (args: readonly string[]) => string;

export interface DashboardSpawnOptions extends BootGateOptions {
  /**
   * An already-resolved gate state, stamped into the spawn env verbatim so the
   * invoking shell's gate env cannot change it. `pan reload` passes one: Deacon
   * forced on, resume carried from the server it replaces (PAN-3899). Explicit
   * `deacon`/`resume` options still apply on top.
   */
  readonly bootGates?: BootGateState;
  readonly serverPath?: string;
  readonly repoRoot?: string;
  readonly runSystemctl?: SystemctlRunner;
  /** PAN-4311: systemd CPUWeight for the dashboard unit; defaults to resources.dashboard_cpu_weight. */
  readonly dashboardCpuWeight?: number;
}

export function spawnDashboardDetached(config: PlatformConfig, opts?: DashboardSpawnOptions): DashboardSpawnHandle {
  const serverPath = opts?.serverPath ?? resolveBundledServerPath();
  if (!existsSync(serverPath)) {
    throw new StageError({
      stage: 'dashboard',
      reason: `Dashboard bundle not found. Run \`npm run build\`. Searched: ${searchedBundlePaths().join(', ')}`,
    });
  }
  const baseEnv = { ...process.env };
  if (opts?.bootGates) writeBootGateEnv(baseEnv, opts.bootGates);
  const env = applyBootGateEnv(baseEnv, opts);
  scrubAgentIdentityFromDashboardEnv(env);
  const traefikEnv = config.traefikEnabled
    ? {
        DASHBOARD_URL: `https://${config.traefikDomain}`,
        OVERDECK_TRAEFIK_ENABLED: '1',
        OVERDECK_TRAEFIK_DOMAIN: config.traefikDomain,
        OVERDECK_TRUSTED_ORIGINS: [process.env.OVERDECK_TRUSTED_ORIGINS, `https://${config.traefikDomain}`].filter(Boolean).join(','),
      }
    : {};
  const fullEnv = {
    ...SERVER_MALLOC_ENV,
    ...env,
    ...traefikEnv,
    DASHBOARD_PORT: String(config.dashboardPort),
    API_PORT: String(config.dashboardApiPort),
    PORT: String(config.dashboardApiPort),
    OVERDECK_MODE: 'production',
  };
  const identity = opts?.repoRoot
    ? { repoRoot: resolve(opts.repoRoot), mode: 'primary' as const }
    : resolvePrimaryDashboardIdentity();

  // PAN-2804: a plain detached spawn stays in the INVOKER's cgroup — a
  // watchdog-spawned dashboard dies when overdeck-supervisor.service restarts,
  // and a conversation/flywheel-spawned one dies with that tmux pane's scope.
  // Run the server in its own transient systemd unit (same isolation the
  // shared tmux server gets, PAN-1798) so its lifecycle belongs to nobody.
  const cpuWeight = opts?.dashboardCpuWeight ?? loadConfigSync().config.resources.dashboardCpuWeight;
  const systemdHandle = spawnDashboardSystemdUnit(serverPath, fullEnv, identity.repoRoot, cpuWeight, opts?.runSystemctl);
  if (systemdHandle) return systemdHandle;

  const child = spawn(resolveNode22(), [serverPath], {
    cwd: identity.repoRoot,
    detached: true,
    stdio: openDashboardLogStdio(),
    env: fullEnv,
  });
  child.unref();
  // PAN-4896: only Linux tries systemd-run; elsewhere (macOS launchd) the
  // detached child is the normal path, so there is nothing to warn about.
  if (process.platform === 'linux') {
    console.warn(
      '[dashboard] WARNING (PAN-2804): could not start the dashboard via systemd-run. ' +
        'It shares the invoking process tree\'s cgroup; restarting that unit/scope will kill it.',
    );
  }
  return detachedServerHandle(child.pid);
}

/** A server that runs as a detached process. */
export function detachedServerHandle(pid: number | undefined): DashboardSpawnHandle {
  return {
    stop: () => {
      if (!pid) return;
      try {
        process.kill(pid, 'SIGTERM');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
    },
    pid: async () => pid ?? null,
  };
}

/** Valid systemd --setenv names; skips exported bash functions etc. */
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;
const SYSTEMD_MAIN_PID_POLL_MS = 100;
const SYSTEMD_MAIN_PID_TIMEOUT_MS = 5_000;
/** PAN-7054: these calls are synchronous, so only their own timeout can end one that hangs. */
const SYSTEMD_QUERY_LIMIT_MS = 5_000;
const SYSTEMD_RUN_LIMIT_MS = 30_000;
/** Above systemd's default 90 s before it kills a unit that does not stop. */
const SYSTEMD_STOP_LIMIT_MS = 100_000;

async function resolveSystemdMainPid(unit: string, runSystemctl: SystemctlRunner): Promise<number | null> {
  const deadline = Date.now() + SYSTEMD_MAIN_PID_TIMEOUT_MS;
  while (true) {
    let output: string;
    try {
      output = runSystemctl(['--user', 'show', '-p', 'MainPID', '--value', unit]);
    } catch {
      return null;
    }

    const value = output.trim();
    if (value === '') return null;
    const pid = Number(value);
    if (Number.isInteger(pid) && pid > 0) return pid;
    if (Date.now() >= deadline) return null;
    await new Promise(resolve => setTimeout(resolve, SYSTEMD_MAIN_PID_POLL_MS));
  }
}

const runSystemctlSync: SystemctlRunner = (args) =>
  execFileSync('systemctl', [...args], { encoding: 'utf8', timeout: SYSTEMD_QUERY_LIMIT_MS });

/** A server that runs in the transient systemd unit `unit` (without `.service`). */
export function systemdServerHandle(unit: string, runSystemctl: SystemctlRunner = runSystemctlSync): DashboardSpawnHandle {
  const service = `${unit}.service`;
  return {
    unit,
    stop: () => {
      try {
        execFileSync('systemctl', ['--user', 'stop', service], { stdio: 'ignore', timeout: SYSTEMD_STOP_LIMIT_MS });
      } catch (stopError) {
        try {
          execFileSync('systemctl', ['--user', 'is-active', '--quiet', service], { stdio: 'ignore', timeout: SYSTEMD_QUERY_LIMIT_MS });
        } catch {
          return; // The unit already exited and was collected.
        }
        throw stopError;
      }
    },
    pid: () => resolveSystemdMainPid(service, runSystemctl),
  };
}

function spawnDashboardSystemdUnit(
  serverPath: string,
  fullEnv: Record<string, string | undefined>,
  repoRoot: string,
  cpuWeight: number,
  systemctlRunner?: SystemctlRunner,
): DashboardSpawnHandle | null {
  if (process.platform !== 'linux') return null;
  try {
    mkdirSync(dirname(DASHBOARD_LOG_FILE), { recursive: true });
    const unitName = `overdeck-dashboard-${Date.now()}`;
    const setenvArgs = Object.entries(fullEnv)
      .filter(([k, v]) => v !== undefined && ENV_NAME_RE.test(k))
      .flatMap(([k, v]) => ['--setenv', `${k}=${v}`]);
    execFileSync(
      'systemd-run',
      [
        '--user', '--unit', unitName,
        '--collect', '--quiet',
        // The dashboard is the orchestrator — shed agents before it (PAN-2500).
        '--property=ManagedOOMPreference=avoid',
        // PAN-4311: a weight enables the cpu controller in app.slice, so the
        // dashboard's event loop is scheduled per cgroup, not as one thread of many.
        `--property=CPUWeight=${cpuWeight}`,
        `--property=StandardOutput=append:${DASHBOARD_LOG_FILE}`,
        `--property=StandardError=append:${DASHBOARD_LOG_FILE}`,
        // /api/health identity derives repoRoot from the server's cwd; keep it.
        `--property=WorkingDirectory=${repoRoot}`,
        ...setenvArgs,
        resolveNode22(), serverPath,
      ],
      { stdio: 'ignore', timeout: SYSTEMD_RUN_LIMIT_MS },
    );
    return systemdServerHandle(unitName, systemctlRunner);
  } catch (error) {
    // A call that timed out may still have started the unit: a detached spawn would then be a second dashboard.
    if ((error as NodeJS.ErrnoException).code === 'ETIMEDOUT') {
      throw new StageError({ stage: 'dashboard', reason: `systemd-run did not answer within ${SYSTEMD_RUN_LIMIT_MS / 1000}s` });
    }
    return null;
  }
}

async function recordRestartStatus(
  startedAt: number,
  success: boolean,
  error?: string,
  phase: RestartPhase = success ? 'healthy' : 'failed',
): Promise<void> {
  await writeRestartStatus({
    ts: new Date().toISOString(),
    trigger: 'pan restart',
    success,
    phase,
    error,
    durationMs: Date.now() - startedAt,
    attempts: 1,
    pid: process.pid,
    initiator: process.env.OVERDECK_RESTART_INITIATOR ?? process.env.OVERDECK_AGENT_ID,
    issueId: process.env.OVERDECK_ISSUE_ID,
  });
}

async function reportHeldRestartLock(startedAt: number): Promise<void> {
  const holder = await readRestartLockHolder();
  const heldBy = holder ? `held by PID ${holder.pid} (${holder.caller})` : 'held by another process';
  const error = `restart in progress (${heldBy})`;
  console.error(chalk.yellow(error));
  await recordRestartStatus(startedAt, false, error);
  process.exitCode = 2;
}

/**
 * `pan restart approve` — the operator's terminal-side equivalent of the
 * dashboard banner's "Restart now" button. It releases every restart request
 * that is currently blocked; it does not start a restart of its own.
 */
export async function restartApproveCommand(): Promise<void> {
  if (await refuseIfRestartHeld('approve the waiting restart requests')) return;
  const result = await approveRestartGate();
  if (!result) {
    console.error(chalk.yellow(
      'Could not reach the dashboard restart gate, so nothing was approved. The gate lives in the ' +
        'dashboard server — check it is running with `pan status`, or run `pan restart --now` if you ' +
        'simply want to restart the dashboard right now.',
    ));
    process.exitCode = 1;
    return;
  }
  if (result.pendingCount === 0) {
    console.log('No restart requests were waiting for approval, so nothing changed.');
    return;
  }
  console.log(chalk.green(
    `✓ Approved ${result.pendingCount} waiting restart request(s). One of them restarts the dashboard now; ` +
      'the others skip their own restart because that one restart covers them.',
  ));
}

/**
 * `pan restart --now` — the operator bypass. It never waits on the gate: every
 * gate call has a short budget and any failure falls straight through to a
 * plain ungated restart.
 *
 * It still talks to the gate, because "now" has to mean "now" for everybody. By
 * registering itself, approving the epoch and taking the claim, the restart it
 * performs also satisfies every requester that was blocked, instead of leaving
 * them waiting against the freshly booted server.
 *
 * Returns `handed-off` when another process already owns the restart lock: that
 * process performs the restart this command just approved, so starting a second
 * one here would restart the dashboard twice.
 */
async function runRestartNowBypass(
  scope: 'dashboard' | 'full',
  options: { reloadHandoffOnly?: boolean } = {},
): Promise<'restart' | 'handed-off' | 'no-handoff'> {
  const requesterId = restartGateRequesterId('restart');
  const lockHolder = await readRestartLockHolder();
  if (options.reloadHandoffOnly && lockHolder?.caller !== 'pan reload') return 'no-handoff';

  await registerRestartGateRequest({
    requesterId,
    kind: 'restart',
    reason: `pan restart --now (${scope})`,
  });
  const approved = await approveRestartGate();

  if (lockHolder && approved) {
    console.log(chalk.green(
      `✓ Approved ${approved.pendingCount} waiting restart request(s).`,
    ));
    console.log(
      `  PID ${lockHolder.pid} (${lockHolder.caller}) already holds the restart lock and performs the restart, ` +
        'so this command did not start a second one.',
    );
    return 'handed-off';
  }

  if (options.reloadHandoffOnly) return 'no-handoff';

  await claimRestartGate(requesterId);
  return 'restart';
}

/**
 * `OVERDECK_RESTART_INITIATOR` values that mark an *involuntary* restart —
 * autonomous recovery, not somebody asking for a deploy. Those must never wait
 * for an operator: the supervisor watchdog restarts a dashboard that is already
 * failing its own users, so there is nothing left to interrupt.
 */
const INVOLUNTARY_RESTART_INITIATORS = new Set(['supervisor-watchdog']);

/**
 * Block until the operator approves this restart, unless the caller already
 * cleared the gate (the deploy script sets RESTART_GATE_CLAIMED_ENV on the
 * `pan restart` child it spawns to perform the restart it was granted) or the
 * restart is involuntary recovery.
 *
 * Returns false when another approved requester already restarted the
 * dashboard, in which case this command must not restart again.
 */
async function awaitRestartGate(scope: 'dashboard' | 'full', startedAt: number): Promise<boolean> {
  if (process.env[RESTART_GATE_CLAIMED_ENV] === '1') return true;
  if (INVOLUNTARY_RESTART_INITIATORS.has(process.env.OVERDECK_RESTART_INITIATOR ?? '')) return true;

  const outcome = await waitForRestartApproval({
    requesterId: restartGateRequesterId('restart'),
    kind: 'restart',
    reason: `pan restart --${scope}`,
  }, scope === 'full' ? { maxWaitMs: FULL_RESTART_APPROVAL_LIMIT_MS } : {});
  if (outcome.proceed) return true;

  if (outcome.reason === 'timed-out') {
    console.error(chalk.red(`✗ Nothing was restarted: ${outcome.detail}.`));
    console.error(chalk.dim('  Run `pan restart --full --now` to restart without the approval wait.'));
    await recordFullRestartNotStarted(startedAt, outcome.detail);
    process.exitCode = 1;
    return false;
  }

  console.log(chalk.green('✓ Dashboard already restarted by an approved request — nothing left to do here.'));
  console.log(chalk.dim(`  ${outcome.detail}.`));
  return false;
}

/** Move a supervisor of another build onto the dashboard copy this CLI runs from; warn on failure. */
async function moveSupervisorBeforeDashboard(): Promise<void> {
  const { moveSupervisorToCopy, supervisorMoveFailedMessage } = await import('../../lib/deploy/copy-supervisor.js');
  const outcome = await moveSupervisorToCopy();
  if (outcome.kind === 'failed') console.warn(chalk.yellow(supervisorMoveFailedMessage(outcome.error)));
}

export async function shouldRunManualSupervisorCycle(env: NodeJS.ProcessEnv = process.env): Promise<boolean> {
  if (env.OVERDECK_SKIP_SUPERVISOR_CYCLE === '1') return false;

  try {
    const { supervisorUnitAllowed, systemdUserAvailable, isSupervisorUnitActive } = await import('../../lib/systemd.js');
    // A non-canonical home's supervisor is its own process, never the shared unit.
    if (!supervisorUnitAllowed(env)) return true;
    return !(await systemdUserAvailable() && await isSupervisorUnitActive());
  } catch {
    return true;
  }
}

export async function restartCommand(options: RestartOptions): Promise<void> {
  const scope = await resolveScope(options);
  if (scope !== 'full') return runRestart(options, scope);
  const stopRecordingInterrupts = recordFullRestartInterrupts(Date.now());
  try {
    await runRestart(options, scope);
  } finally {
    stopRecordingInterrupts();
  }
}

async function runRestart(options: RestartOptions, scope: 'dashboard' | 'cliproxy' | 'traefik' | 'full'): Promise<void> {
  let startedAt = Date.now();
  if ((scope === 'dashboard' || scope === 'full') && refuseNonPrimaryDashboardCwd(process.cwd(), 'restart')) {
    if (scope === 'full') await recordFullRestartNotStarted(startedAt, 'refused: run from a checkout that is not the primary one');
    return;
  }
  const config = readPlatformConfig();
  let healthTimeoutMs: number | undefined;
  try {
    healthTimeoutMs = options.healthTimeout
      ? parseHealthTimeoutMs(options.healthTimeout, 15_000)
      : undefined;
  } catch (err) {
    console.error(chalk.red(`Error: ${(err as Error).message}`));
    return exitCli(2);
  }

  // PAN-5007: the operator restart hold stops every voluntary dashboard
  // restart, `--now` included. The supervisor watchdog is exempt: it restarts a
  // dashboard that is already failing, so the live links are already gone.
  if (
    (scope === 'dashboard' || scope === 'full')
    && !INVOLUNTARY_RESTART_INITIATORS.has(process.env.OVERDECK_RESTART_INITIATOR ?? '')
    && await refuseIfRestartHeld('restart the dashboard')
  ) {
    if (scope === 'full') await recordFullRestartNotStarted(startedAt, 'refused: the operator restart hold is active');
    return;
  }

  const bootGates = resolveBootGates(options);
  console.log(chalk.dim(`  Boot gates: ${formatBootGateState(bootGates)}`));

  console.log(chalk.bold(`Restarting Overdeck (${scope})...\n`));

  // Refuse to hijack a running `pan dev` session into detached production mode.
  if (scope === 'dashboard' || scope === 'full') {
    const { readDevSupervisorMarker, devSupervisorRefusalLines } = await import('../../lib/dev-supervisor.js');
    const dev = readDevSupervisorMarker();
    if (dev) {
      for (const line of devSupervisorRefusalLines('restart the dashboard', dev)) {
        console.error(chalk.yellow(line));
      }
      if (scope === 'full') await recordFullRestartNotStarted(startedAt, 'refused: a `pan dev` session owns the dashboard');
      process.exitCode = 2;
      return;
    }
  }

  let herdrFailure = scope === 'full' ? await ensureHerdrForFullRestart(options) : null;

  const lockInherited = process.env.OVERDECK_RESTART_LOCK_HELD === '1';
  const needsRestartLock = (scope === 'dashboard' || scope === 'full') && !lockInherited;
  const restartInitiator = process.env.OVERDECK_AGENT_ID;
  if (needsRestartLock && restartInitiator && options.now) {
    // An agent-owned `pan reload` already holds the lock while it waits at the
    // approval gate. Let `--now` approve that request and step aside before the
    // deploy-window guard mistakes the reload itself for a competing deploy.
    if (await runRestartNowBypass(scope, { reloadHandoffOnly: true }) === 'handed-off') return;
  }
  if (needsRestartLock && restartInitiator) {
    console.log(chalk.yellow(
      '  This agent-issued restart will disconnect every live conversation and terminal until clients reconnect.',
    ));
  }

  // A restart asked for from the CLI is voluntary, so by default it waits for
  // an approval (banner or `pan restart approve`): open pages and terminals lose
  // their connection for a moment, while conversations go on. Gate after the cheap refusals above (no
  // point registering a request this command would refuse anyway) and before
  // the restart lock, so a blocked `pan restart` never holds the lock that
  // `pan restart --now` needs. The supervisor watchdog reaches this command too
  // (src/supervisor/restart-spawn.ts spawns `pan restart --dashboard`), and
  // awaitRestartGate exempts it: that restart is involuntary recovery.
  if (scope === 'dashboard' || scope === 'full') {
    if (options.now) {
      if (await runRestartNowBypass(scope) === 'handed-off') return;
    } else if (!await awaitRestartGate(scope, startedAt)) {
      return;
    }
    // The wait can be long, so the pre-wait clock would report a restart that
    // "took" as long as the operator was away.
    startedAt = Date.now();
  }

  let restartLock: RestartLockHandle | null = null;
  if (needsRestartLock) {
    restartLock = await acquireRestartLock('pan restart');
    if (!restartLock) {
      await reportHeldRestartLock(startedAt);
      return;
    }
  }

  let stageTimedOut = false;
  try {
    if (scope === 'dashboard' || scope === 'full') {
      await restartLock?.refresh();
      // Persist the initiator and destructive phase before any SIGTERM. A
      // failed write aborts here, while the existing dashboard is still alive.
      await recordRestartStatus(startedAt, false, undefined, 'stopping');
      // PAN-7119 D-6: after the gate and the lock, before the old dashboard
      // stops, so an old supervisor never treats the new dashboard as foreign.
      await moveSupervisorBeforeDashboard();
    }
    switch (scope) {
      case 'dashboard': {
        if (await shouldRunManualSupervisorCycle()) {
          try {
            const { stopSupervisorProcess, startSupervisorProcess } = await import('../../lib/supervisor.js');
            stopSupervisorProcess();
            startSupervisorProcess();
          } catch { /* non-fatal */ }
        }

        const result = await restartDashboard(config, () => spawnDashboardDetached(config, options), {
          healthTimeoutMs,
          expectedIdentity: resolvePrimaryDashboardIdentity(),
        });
        await recordRestartStatus(startedAt, true);
        console.log(chalk.green(result.ownershipVerified
          ? '✓ Dashboard restarted and healthy'
          : '✓ Dashboard restarted and healthy — ownership unverified: could not resolve the spawned server pid'));
        console.log(chalk.dim('  CLIProxy and Traefik were left running.'));
        break;
      }
      case 'cliproxy': {
        const cliproxy = await import('../../lib/cliproxy.js');
        await restartCliproxy({
          stopCliproxy: cliproxy.stopCliproxy,
          startCliproxy: () => cliproxy.startCliproxy({ download: true }),
          isCliproxyRunning: cliproxy.isCliproxyRunning,
          installCliproxy: cliproxy.installCliproxy,
        }, { force: options.force === true });
        if (options.force) {
          console.log(chalk.green('✓ CLIProxy reinstalled at pinned version and restarted'));
        } else {
          console.log(chalk.green('✓ CLIProxy restarted'));
        }
        console.log(chalk.dim('  Dashboard and Traefik were left running.'));
        break;
      }
      case 'traefik': {
        await restartTraefik(config);
        console.log(chalk.green('✓ Traefik restarted'));
        console.log(chalk.dim('  Dashboard and CLIProxy were left running.'));
        break;
      }
      case 'full': {
        await runFullRestart(config, { healthTimeoutMs, bootGateOptions: options });
        // It may have come back since, during the approval wait or with the new dashboard.
        if (herdrFailure !== null) herdrFailure = await ensureHerdrForFullRestart(options);
        await recordRestartStatus(startedAt, herdrFailure === null, herdrFailure === null ? undefined : `[herdr] ${herdrFailure}`);
        if (herdrFailure !== null) {
          console.error(chalk.red(`✗ [herdr] ${herdrFailure}`));
          console.error(chalk.dim('  Everything else restarted. Agents and conversations cannot start until Herdr runs: see `pan doctor`.'));
          process.exitCode = 1;
        }
        break;
      }
    }
  } catch (err) {
    const message = err instanceof StageError
      ? `[${err.failure.stage}] ${err.failure.reason}`
      : (err as Error)?.message || String(err);
    if (scope === 'dashboard' || scope === 'full') {
      await recordRestartStatus(startedAt, false, message);
    }
    if (err instanceof StageError) {
      console.error(chalk.red(`✗ ${message}`));
      console.error(
        chalk.dim(
          '  Other components were left in their prior state. ' +
            'Run `pan status` to inspect, or `pan restart --full` to rebuild the stack.',
        ),
      );
    } else {
      console.error(chalk.red('✗ Restart failed:'), message);
    }
    process.exitCode = 1;
    // A stage that passed its limit may have left a child running, which would keep this process alive.
    stageTimedOut = err instanceof StageTimeoutError;
  } finally {
    await restartLock?.release();
  }
  if (stageTimedOut) await exitCli(1);
}

/**
 * Full restart: stop everything, then start everything. Uses the same shared
 * lifecycle primitives so the health-gating is identical to scoped restarts.
 *
 * Covers the same three components that `pan down` + `pan up` cover — dashboard,
 * CLIProxy, Traefik — so `pan restart --full` is a true stack rebuild. Herdr is
 * never stopped here, because that closes every agent pane; a dead one was
 * already started by `ensureHerdrForFullRestart`.
 */
async function runFullRestart(
  config: PlatformConfig,
  opts: { healthTimeoutMs?: number; bootGateOptions?: BootGateOptions },
): Promise<void> {
  // ── Stop phase ──
  // Dashboard first so it doesn't spam errors while sidecars die.
  await runRestartStage('Stopping the dashboard', 'dashboard', FULL_RESTART_STAGE_LIMIT_MS.stopDashboard, () => stopDashboard(config, { announceRestart: announceDashboardRestart }));

  try {
    const { stopSupervisorProcess } = await import('../../lib/supervisor.js');
    stopSupervisorProcess();
  } catch {
    // non-fatal
  }

  if (config.traefikEnabled) {
    await runRestartStage('Stopping Traefik', 'traefik', FULL_RESTART_STAGE_LIMIT_MS.stopTraefik, () => stopTraefik(config, FULL_RESTART_STAGE_LIMIT_MS.stopTraefik - SUBPROCESS_MARGIN_MS));
  }

  // ── Start phase ──
  // Traefik first so routes exist before anything binds; CLIProxy before
  // dashboard so GPT-backed agents have their router from t=0.
  if (config.traefikEnabled) {
    await runRestartStage('Starting Traefik', 'traefik', FULL_RESTART_STAGE_LIMIT_MS.startTraefik, () => startTraefik(config, FULL_RESTART_STAGE_LIMIT_MS.startTraefik - SUBPROCESS_MARGIN_MS));
  }

  // restartCliproxy handles stop-sleep-start-verify in one shot.
  // Windows without one: there is nothing to restart until a model needs it (PAN-8131).
  const cliproxy = await import('../../lib/cliproxy.js');
  if (!cliproxy.cliproxyWaitsForModel()) {
    await runRestartStage('Restarting CLIProxy', 'cliproxy', FULL_RESTART_STAGE_LIMIT_MS.cliproxy, () => restartCliproxy({
      stopCliproxy: cliproxy.stopCliproxy,
      startCliproxy: cliproxy.startCliproxy,
      isCliproxyRunning: cliproxy.isCliproxyRunning,
      installCliproxy: cliproxy.installCliproxy,
    }));
  }

  console.log(chalk.dim('  Starting the dashboard and waiting for its health check…'));
  const spawnedDashboard = spawnDashboardDetached(config, opts.bootGateOptions);
  const spawnedPid = await spawnedDashboard.pid?.() ?? null;
  try {
    await waitForDashboardHealth(config.dashboardApiPort, {
      timeoutMs: opts.healthTimeoutMs,
      expectedIdentity: resolvePrimaryDashboardIdentity(),
      expectedPid: spawnedPid ?? undefined,
    });
  } catch (error) {
    await spawnedDashboard.stop();
    throw error;
  }

  try {
    const { startSupervisorProcess } = await import('../../lib/supervisor.js');
    startSupervisorProcess();
  } catch {
    // non-fatal
  }

  console.log(chalk.green(spawnedPid !== null
    ? '✓ Full stack restarted and healthy'
    : '✓ Full stack restarted and healthy — dashboard ownership unverified: could not resolve the spawned server pid'));
}
