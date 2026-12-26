/**
 * PAN-5729: put the supervisor (127.0.0.1:<dashboard port + 1>) on the build
 * `pan reload` just put live. `pan reload` used to restart only the dashboard,
 * so a supervisor fix (#5715) stayed out of service until a manual restart.
 *
 * The supervisor runs under exactly one manager, checked in the order
 * `pan up` starts it: the systemd user unit, else the macOS launchd agent,
 * else a plain process with a pidfile. The unit or plist is first retargeted
 * at the stable `deployments/dashboard/current` link (only the bundle path
 * changes), then restarted. Success is the supervisor's own /health naming
 * the expected commit. The dashboard runs in its own unit, so it stays up.
 */

import { resolve } from 'node:path';

import { getOverdeckHome } from '../paths.js';
import { fetchHealthBody } from './running-boot-gates.js';

export type SupervisorManager = 'systemd' | 'launchd' | 'process';

export type SupervisorRedeployOutcome =
  | { readonly kind: 'restarted'; readonly manager: SupervisorManager; readonly buildCommit: string | null; readonly note?: string }
  | { readonly kind: 'not-running' }
  | { readonly kind: 'skipped'; readonly reason: string }
  | { readonly kind: 'failed'; readonly manager: SupervisorManager; readonly error: string };

export interface SupervisorRedeployDeps {
  readonly env: NodeJS.ProcessEnv;
  readonly platform: NodeJS.Platform;
  readonly supervisorPort: () => number;
  /** The bundle to restart on; null skips the restart. */
  readonly supervisorBundle: () => string | null;
  /**
   * A new working directory for the unit or launch agent, or undefined to keep
   * its own. A dashboard copy passes OVERDECK_HOME (PAN-7119).
   */
  readonly workingDirectory?: string;
  readonly systemd: {
    readonly allowed: (env: NodeJS.ProcessEnv) => boolean;
    readonly available: () => Promise<boolean>;
    readonly active: () => Promise<boolean>;
    readonly retarget: (bundle: string, workingDirectory?: string) => Promise<'retargeted' | 'unchanged' | 'missing' | 'unexpected'>;
    readonly restart: () => Promise<void>;
  };
  readonly launchd: {
    readonly loaded: () => Promise<{ loaded: boolean }>;
    /**
     * Whether the agent serves this process's OVERDECK_HOME. An agent of
     * another home is left alone, as the systemd unit is (PAN-7119 review).
     */
    readonly servesThisHome: () => Promise<boolean>;
    readonly retargetAndRestart: (bundle: string, workingDirectory?: string) => Promise<{ result: 'retargeted' | 'unchanged' | 'missing' | 'unexpected' }>;
  };
  readonly process: {
    readonly running: () => boolean;
    readonly restart: (bundle: string) => void;
  };
  readonly fetchHealth: (url: string, timeoutMs: number) => Promise<unknown>;
}

/** How long the restarted supervisor has to answer /health with the expected build. */
export const SUPERVISOR_HEALTH_WAIT_MS = 15_000;
const SUPERVISOR_HEALTH_POLL_MS = 250;
const SUPERVISOR_HEALTH_REQUEST_MS = 1_000;

async function defaultDeps(): Promise<SupervisorRedeployDeps> {
  const systemd = await import('../systemd.js');
  const launchd = await import('../launchd.js');
  const supervisor = await import('../supervisor.js');
  const { currentSupervisorBundle } = await import('./current-deployment.js');
  return {
    env: process.env,
    platform: process.platform,
    supervisorPort: supervisor.getSupervisorPort,
    // The promoted generation through `current`, even when the reload runs
    // from a source checkout. No fallback to resolveSupervisorBundle(): that
    // would retarget the unit at the invoking checkout's dist/.
    supervisorBundle: currentSupervisorBundle,
    systemd: {
      allowed: systemd.supervisorUnitAllowed,
      available: systemd.systemdUserAvailable,
      active: systemd.isSupervisorUnitActive,
      retarget: (bundle, workingDirectory) => systemd.retargetSupervisorUnit(bundle, undefined, workingDirectory),
      restart: systemd.restartSupervisorUnit,
    },
    launchd: {
      loaded: () => launchd.isSupervisorAgentLoaded(),
      servesThisHome: async () => {
        const agentHome = await launchd.supervisorAgentHome();
        return agentHome !== null && resolve(agentHome) === resolve(getOverdeckHome());
      },
      retargetAndRestart: (bundle, workingDirectory) => launchd.retargetSupervisorAgent(bundle, undefined, workingDirectory),
    },
    process: {
      running: supervisor.isSupervisorRunning,
      restart: (bundle) => {
        supervisor.stopSupervisorProcess();
        supervisor.startSupervisorProcess(bundle);
      },
    },
    fetchHealth: fetchHealthBody,
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function shortSha(sha: string | null | undefined): string {
  return sha ? sha.slice(0, 12) : 'unknown';
}

/**
 * Poll the supervisor's /health until it names `expectedCommit` (any answer
 * when no commit is expected). Returns the last commit seen, or an error when
 * the supervisor never answered, or answered with another build, in time.
 */
function healthUrl(d: SupervisorRedeployDeps): string {
  return `http://127.0.0.1:${d.supervisorPort()}/health`;
}

/** The running supervisor's pid from /health, or null (not answering, or a build older than the pid field). */
async function readSupervisorPid(d: SupervisorRedeployDeps): Promise<number | null> {
  try {
    const body = await d.fetchHealth(healthUrl(d), SUPERVISOR_HEALTH_REQUEST_MS) as { ok?: unknown; pid?: unknown } | null;
    return body?.ok === true && typeof body.pid === 'number' ? body.pid : null;
  } catch {
    return null;
  }
}

async function waitForSupervisorBuild(
  d: SupervisorRedeployDeps,
  expectedCommit: string | undefined,
  previousPid: number | null,
): Promise<{ buildCommit: string | null } | { error: string }> {
  const url = healthUrl(d);
  let answered = false;
  let lastCommit: string | null = null;
  for (let waited = 0; ; waited += SUPERVISOR_HEALTH_POLL_MS) {
    try {
      const body = await d.fetchHealth(url, SUPERVISOR_HEALTH_REQUEST_MS) as { ok?: unknown; pid?: unknown; buildCommit?: unknown } | null;
      // `restart --no-block` returns before the old process stops: an answer
      // from the pid seen before the restart is the old supervisor, even when
      // it already runs the expected commit (a reload of an unchanged main).
      const fromOldProcess = previousPid !== null && body?.pid === previousPid;
      if (body?.ok === true && !fromOldProcess) {
        answered = true;
        lastCommit = typeof body.buildCommit === 'string' && body.buildCommit.trim() ? body.buildCommit.trim() : null;
        if (!expectedCommit || lastCommit === expectedCommit) return { buildCommit: lastCommit };
      }
    } catch {
      // Not listening yet: the restart is still in progress.
    }
    if (waited >= SUPERVISOR_HEALTH_WAIT_MS) break;
    await new Promise((resolve) => setTimeout(resolve, SUPERVISOR_HEALTH_POLL_MS));
  }
  const seconds = SUPERVISOR_HEALTH_WAIT_MS / 1000;
  return answered
    ? { error: `the supervisor still runs build ${shortSha(lastCommit)} after ${seconds}s, not ${shortSha(expectedCommit)}` }
    : { error: previousPid !== null
      ? `the supervisor did not answer ${url} from a new process within ${seconds}s after the restart (pid ${previousPid} answered before it)`
      : `the supervisor did not answer ${url} within ${seconds}s after the restart` };
}

async function confirm(
  d: SupervisorRedeployDeps,
  manager: SupervisorManager,
  expectedCommit: string | undefined,
  previousPid: number | null,
  note?: string,
): Promise<SupervisorRedeployOutcome> {
  const seen = await waitForSupervisorBuild(d, expectedCommit, previousPid);
  if ('error' in seen) return { kind: 'failed', manager, error: seen.error };
  return { kind: 'restarted', manager, buildCommit: seen.buildCommit, ...(note ? { note } : {}) };
}

/**
 * Restart the supervisor on the active deployment and confirm it runs
 * `expectedCommit`. Never throws. `OVERDECK_SKIP_SUPERVISOR_CYCLE=1` (set on
 * the `pan restart` the supervisor itself spawns) skips it: restarting the
 * supervisor from inside its own process tree would kill the caller.
 */
export async function redeploySupervisor(
  expectedCommit: string | undefined,
  deps?: Partial<SupervisorRedeployDeps>,
): Promise<SupervisorRedeployOutcome> {
  let d: SupervisorRedeployDeps;
  try {
    d = { ...(await defaultDeps()), ...deps };
  } catch (error) {
    return { kind: 'skipped', reason: `could not load the supervisor helpers: ${errorText(error)}` };
  }
  if (d.env.OVERDECK_SKIP_SUPERVISOR_CYCLE === '1') {
    return { kind: 'skipped', reason: 'OVERDECK_SKIP_SUPERVISOR_CYCLE=1 (called from inside the supervisor)' };
  }

  let bundle: string | null;
  try {
    bundle = d.supervisorBundle();
  } catch (error) {
    return { kind: 'skipped', reason: errorText(error) };
  }
  if (!bundle) {
    return { kind: 'skipped', reason: 'deployments/dashboard/current does not resolve to a built supervisor, so nothing was retargeted or restarted' };
  }

  try {
    if (d.systemd.allowed(d.env) && await d.systemd.available() && await d.systemd.active()) {
      const previousPid = await readSupervisorPid(d);
      const retarget = await d.systemd.retarget(bundle, d.workingDirectory);
      await d.systemd.restart();
      const note = retarget === 'unexpected'
        ? 'its unit has a hand-edited ExecStart=, so it was restarted without being repointed at the stable path'
        : undefined;
      return await confirm(d, 'systemd', expectedCommit, previousPid, note);
    }
  } catch (error) {
    return { kind: 'failed', manager: 'systemd', error: errorText(error) };
  }

  try {
    if (d.platform === 'darwin' && (await d.launchd.loaded()).loaded && await d.launchd.servesThisHome()) {
      const previousPid = await readSupervisorPid(d);
      const { result } = await d.launchd.retargetAndRestart(bundle, d.workingDirectory);
      if (result === 'unexpected' || result === 'missing') {
        // Unlike a systemd unit, a plist that does not match the rendered form
        // is not restarted: kickstart would bring back whatever it names.
        return {
          kind: 'failed',
          manager: 'launchd',
          error: `the launch agent plist is ${result === 'missing' ? 'missing' : 'hand-edited'}, so it was not restarted; run \`pan connect\` to rewrite it`,
        };
      }
      return await confirm(d, 'launchd', expectedCommit, previousPid);
    }
  } catch (error) {
    return { kind: 'failed', manager: 'launchd', error: errorText(error) };
  }

  try {
    if (d.process.running()) {
      const previousPid = await readSupervisorPid(d);
      d.process.restart(bundle);
      return await confirm(d, 'process', expectedCommit, previousPid);
    }
  } catch (error) {
    return { kind: 'failed', manager: 'process', error: errorText(error) };
  }

  return { kind: 'not-running' };
}
