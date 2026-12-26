import chalk from 'chalk';
import { statSync } from 'fs';
import { resolve } from 'path';
import { reportComposerReloadProgress } from '../../lib/composer-commands/reload.js';
import {
  activateDashboardDeployment,
  buildDashboardFromOriginMain,
  dashboardDeploymentRoots,
  isAncestorCommit,
  liveDashboardDeploymentRoots,
  removeDashboardDeployment,
  resolveOriginMainSha,
  runGitAsync,
  selectDashboardDeploymentRoot,
  sweepDashboardDeployments,
  type DashboardDeployment,
  type DashboardDeploymentActivation,
} from '../../lib/deploy/build-from-origin.js';
import {
  readActiveDashboardBundle,
  writeActiveDashboardBundle,
} from '../../lib/deploy/active-dashboard-bundle.js';
import { repointGlobalCliToDeployment } from '../../lib/deploy/global-cli-link.js';
import { pointCurrentDeployment } from '../../lib/deploy/current-deployment.js';
import { redeploySupervisor } from '../../lib/deploy/supervisor-redeploy.js';
import { writePanCliShims } from '../../lib/pan-cli-shim.js';
import { acquireReloadLock, reloadSupersedeDetail } from '../../lib/deploy/reload-supersede.js';
import { recheckGreenTarget, resolveGreenTarget } from '../../lib/deploy/green-target.js';
import { readRunningBuildCommit, readRunningDashboardBootGates } from '../../lib/deploy/running-boot-gates.js';
import { formatBootGateState, type BootGateState } from '../../lib/boot-gates.js';
import { supervisorDeploymentFailure } from '../../lib/channels/pty-supervisor-locate.js';
import { dashboardServerBootFailure } from '../../lib/deploy/dashboard-bundle-integrity.js';
import { acquireRestartLock, readRestartLockHolder } from '../../lib/restart-lock.js';
import { readRestartHold, restartHoldRefusal } from '../../lib/restart-hold.js';
import {
  leavesDashboardRunning,
  parseHealthTimeoutMs,
  readPlatformConfig,
  restartDashboard,
  StageError,
  type DashboardRestartResult,
} from '../../lib/platform-lifecycle.js';
import { GREEN_TARGET_UNKNOWN_REASON, writeRestartStatus, type RestartPhase } from '../../lib/restart-status.js';
import { SHUTDOWN_REFUSAL, isShutdownDrainingSync } from '../../lib/shutdown/drain-record.js';
import { restartGateRequesterId, waitForRestartApproval } from '../../lib/restart-gate-client.js';
import {
  refuseNonPrimaryDashboardCwd,
  resolveBundledServerPath,
  spawnDashboardDetached,
} from './restart.js';
import { findBuildLauncher, startWithBuildLauncher } from './build-launcher.js';

/**
 * Repoint the global `pan` link and the cli-bin shim at the just-activated
 * generation and narrate the outcome. Returns an error string when either
 * repoint failed — the caller decides whether that fails the reload.
 */
async function reportCliRepoint(deployRoot: string): Promise<string | null> {
  const linkError = await reportGlobalCliRepoint(deployRoot);
  const shimError = await reportCliShimRepoint(deployRoot);
  return linkError ?? shimError;
}

/**
 * Everything that follows a generation when it becomes the active deployment:
 * the stable `current` link (PAN-5729), the CLI (PAN-3538, PAN-5225) and, when
 * the dashboard is confirmed on it, the supervisor (PAN-5729). Returns the
 * first error; the caller decides whether that fails the reload. Never called
 * on a rollback or discard path, which delete the generation.
 */
async function promoteGeneration(
  deployment: DashboardDeployment,
  options: { restartSupervisor: boolean },
): Promise<string | null> {
  const linkError = await reportCurrentLinkRepoint(deployment.deployRoot);
  const cliError = await reportCliRepoint(deployment.deployRoot);
  // A failed link repoint leaves the stable path on the previous generation,
  // so a restart would only bring the old supervisor back.
  const supervisorError = options.restartSupervisor && !linkError
    ? await reportSupervisorRedeploy(deployment.builtSha)
    : null;
  return linkError ?? cliError ?? supervisorError;
}

async function reportCurrentLinkRepoint(deployRoot: string): Promise<string | null> {
  try {
    await pointCurrentDeployment(deployRoot);
    return null;
  } catch (error) {
    const message = `supervisor deployment link repoint failed — the supervisor's next start runs the previous generation (PAN-5729): ${(error as Error)?.message || String(error)}`;
    console.error(chalk.red(`✗ ${message}`));
    return message;
  }
}

/**
 * PAN-5729: restart the supervisor on the new build and report the build it
 * answers with. A confirmed failure fails the reload, as a failed CLI repoint
 * does (PAN-3538): the dashboard stays up on the new build, but a supervisor
 * left on old code is the bug this step exists to stop.
 */
async function reportSupervisorRedeploy(builtSha: string | undefined): Promise<string | null> {
  const outcome = await redeploySupervisor(builtSha);
  switch (outcome.kind) {
    case 'restarted':
      console.log(chalk.green(`✓ Supervisor restarted on build ${outcome.buildCommit?.slice(0, 12) ?? 'unknown'} (${outcome.manager})`));
      if (outcome.note) console.log(chalk.yellow(`  ⚠ Supervisor: ${outcome.note}`));
      return null;
    case 'not-running':
      console.log(chalk.dim('  Supervisor not running — nothing to restart; `pan up` starts it on this build.'));
      return null;
    case 'skipped':
      console.log(chalk.dim(`  Supervisor restart skipped: ${outcome.reason}`));
      return null;
    case 'failed': {
      const message = `supervisor restart failed (${outcome.manager}) — the dashboard runs the new build, the supervisor may not (PAN-5729): ${outcome.error}`;
      console.error(chalk.red(`✗ ${message}`));
      return message;
    }
  }
}

/**
 * Repoint the global `pan` link at the just-activated generation and narrate
 * the outcome. Returns an error string when the repoint (or its verification)
 * failed — the caller decides whether that fails the reload. `absent` and
 * `foreign` are healthy no-ops: no global link, or an operator-managed
 * install we must not clobber.
 */
async function reportGlobalCliRepoint(deployRoot: string): Promise<string | null> {
  const result = await repointGlobalCliToDeployment(deployRoot);
  switch (result.status) {
    case 'repointed':
      console.log(chalk.dim(`  global pan CLI → ${result.target}`));
      return null;
    case 'already-current':
    case 'absent':
      return null;
    case 'foreign':
      console.log(chalk.dim(`  global pan CLI left untouched (${result.target ?? 'real install'})`));
      return null;
    case 'error': {
      const message = `global pan CLI repoint failed — CLI still runs the previous generation (PAN-3538): ${result.message}`;
      console.error(chalk.red(`✗ ${message}`));
      return message;
    }
  }
}

/**
 * PAN-5225: `~/.overdeck/cli-bin` comes first on PATH, so it must follow the
 * activated generation too — `pan reload` only ever repointed the second-on-PATH
 * npm-global link, which let the shell `pan` keep running the previous build.
 */
async function reportCliShimRepoint(deployRoot: string): Promise<string | null> {
  const result = await writePanCliShims({ root: deployRoot });
  if (result.status === 'written') {
    console.log(chalk.dim(`  pan CLI shim → ${deployRoot}`));
    return null;
  }
  const reason = result.status === 'missing-bundle' ? `CLI bundle missing at ${result.bundle}` : result.message;
  const message = `pan CLI shim repoint failed — the shell pan still runs the previous generation (PAN-5225): ${reason}`;
  console.error(chalk.red(`✗ ${message}`));
  return message;
}

export interface ReloadOptions {
  skipBuild?: boolean;
  healthTimeout?: string;
  deacon?: boolean;
  resume?: boolean;
  force?: boolean;
  green?: boolean;
}

class UsageError extends Error {}

function parseHealthTimeout(value: string | undefined): number {
  try {
    return parseHealthTimeoutMs(value, 30_000);
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
}

function dashboardBundleMtimeMs(bundlePath = resolveBundledServerPath()): number {
  try {
    return statSync(bundlePath).mtimeMs;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return 0;
    throw error;
  }
}

async function resolvePrimaryRepoRoot(cwd: string): Promise<string> {
  const repoRoot = (await runGitAsync(['rev-parse', '--show-toplevel'], cwd)).stdout.trim();
  if (!repoRoot) {
    throw new Error(`Could not resolve git repository root from ${cwd}`);
  }
  const workspaceMatch = repoRoot.match(/^(.+)\/workspaces\/feature-[^/]+$/);
  return workspaceMatch?.[1] ?? repoRoot;
}

async function recordReloadStatus(
  startedAt: number,
  success: boolean,
  error?: string,
  phase: RestartPhase = success ? 'healthy' : 'failed',
  reason?: string,
): Promise<void> {
  await writeRestartStatus({
    ts: new Date().toISOString(),
    trigger: 'pan reload',
    success,
    phase,
    error,
    reason,
    durationMs: Date.now() - startedAt,
    attempts: 1,
    pid: process.pid,
    initiator: process.env.OVERDECK_RESTART_INITIATOR ?? process.env.OVERDECK_AGENT_ID,
    issueId: process.env.OVERDECK_ISSUE_ID,
  });
}

export async function reloadCommand(options: ReloadOptions): Promise<void> {
  if (isShutdownDrainingSync()) { console.error(SHUTDOWN_REFUSAL); process.exitCode = 1; return; } // PAN-5342 D-11
  const activityId = process.env.OVERDECK_COMPOSER_RELOAD_ACTIVITY;
  const logPath = process.env.OVERDECK_COMPOSER_RELOAD_LOG;
  // Do not pass this command's activity identity into the replacement server.
  delete process.env.OVERDECK_COMPOSER_RELOAD_ACTIVITY;
  delete process.env.OVERDECK_COMPOSER_RELOAD_LOG;
  const progress = (phase: Parameters<typeof reportComposerReloadProgress>[0]) =>
    reportComposerReloadProgress(phase, activityId, logPath);
  await progress('building');
  try {
    const outcome = await runReload(options, progress);
    await progress(outcome === 'superseded' || outcome === 'unchanged' ? outcome : process.exitCode ? 'failed' : 'completed');
  } catch (error) {
    await progress('failed');
    throw error;
  }
}

async function runReload(
  options: ReloadOptions,
  progress: (phase: Parameters<typeof reportComposerReloadProgress>[0]) => Promise<void>,
): Promise<'superseded' | 'unchanged' | void> {
  let startedAt = Date.now();
  let healthTimeoutMs: number;
  try {
    healthTimeoutMs = parseHealthTimeout(options.healthTimeout);
  } catch (error) {
    console.error(chalk.red(`Error: ${(error as Error).message}`));
    process.exitCode = 2;
    return;
  }

  if (refuseNonPrimaryDashboardCwd(process.cwd(), 'reload')) return;

  // PAN-3899: a Deacon-off dashboard identifies as a peer, and a peer is refused
  // the host dashboard port at config load. A `--no-deacon` reload would stop
  // the running dashboard and spawn one that never listens, so refuse it here,
  // before anything is built or stopped.
  if (options.deacon === false) {
    console.error(chalk.red(
      'Refusing `pan reload --no-deacon`: a Deacon-off dashboard runs as a read-only peer, and a peer cannot '
        + 'hold the host dashboard port, so the reload would stop the running dashboard and leave none. '
        + 'Nothing was built or stopped. Run `pan reload` without --no-deacon; the reloaded dashboard runs Deacon.',
    ));
    process.exitCode = 2;
    return;
  }

  // PAN-7036: --green chooses the commit to build; --skip-build builds nothing.
  if (options.green && options.skipBuild) {
    console.error(chalk.red(
      'Refusing `pan reload --green --skip-build`: --green chooses the commit to build, and --skip-build builds nothing.',
    ));
    process.exitCode = 2;
    return;
  }

  // PAN-5007: the operator restart hold refuses every reload, including the
  // `pan dev` hot-restart below, which drops live connections too. Nothing is
  // built while it is held, and a refused reload is not queued.
  const hold = await readRestartHold();
  if (hold) {
    console.error(chalk.red(restartHoldRefusal('reload the dashboard', hold)));
    await recordReloadStatus(startedAt, false, `restart hold active: ${hold.reason}`);
    process.exitCode = 1;
    return;
  }

  // A restart is voluntary, so the operator gate below (and the PAN-5007 hold
  // above) is all that holds it. There is no deploy queue and no deploy window
  // to consult.
  if (process.env.OVERDECK_AGENT_ID) {
    console.log(chalk.yellow(
      '  This agent-issued restart will disconnect every live conversation and terminal until clients reconnect.',
    ));
  }

  // PAN-1662: when a `pan dev` session owns the dashboard, don't refuse — signal
  // it (SIGUSR2) to rebuild the server bundle and hot-restart the API child in
  // place. This applies merged/edited server code without tearing down the
  // interactive dev session or hijacking it into detached production mode. The
  // frontend recovers via its graceful reconnect (PAN-1580). This is also the
  // path the flywheel uses to apply its own merged server changes. It runs
  // before any target resolution, so an unreachable origin never blocks a dev
  // hot-restart (PAN-4888 D12).
  {
    const { readDevSupervisorMarker } = await import('../../lib/dev-supervisor.js');
    const dev = readDevSupervisorMarker();
    if (dev) {
      // PAN-7036 D5: `pan dev` rebuilds its own working tree, which can hold
      // uncommitted code, so it can never honor --green. Plain `pan reload`
      // still hot-restarts a `pan dev` session.
      if (options.green) {
        console.error(chalk.red(
          `Refusing \`pan reload --green\`: pan dev (pid ${dev.pid}) owns the dashboard and rebuilds its own working tree, not a commit that passed CI. Nothing was signalled.`,
        ));
        process.exitCode = 2;
        return;
      }
      const devLock = await acquireRestartLock('pan reload');
      if (!devLock) {
        const holder = await readRestartLockHolder();
        const heldBy = holder ? `held by PID ${holder.pid} (${holder.caller})` : 'held by another process';
        const error = `restart in progress (${heldBy})`;
        console.error(chalk.yellow(error));
        await recordReloadStatus(startedAt, false, error);
        process.exitCode = 2;
        return;
      }
      try {
        try {
          process.kill(dev.pid, 'SIGUSR2');
        } catch (err: any) {
          const msg = `Failed to signal pan dev (pid ${dev.pid}): ${err.message}`;
          console.error(chalk.red(msg));
          await recordReloadStatus(startedAt, false, msg);
          process.exitCode = 2;
          return;
        }
        console.log(chalk.green(`✓ Signaled pan dev (pid ${dev.pid}) to rebuild + hot-restart the dashboard server in place.`));
        console.log(chalk.dim('  Watch the pan dev terminal for "✓ Dashboard server reloaded".'));
        try {
          await recordReloadStatus(startedAt, true, undefined);
        } catch (err: any) {
          const msg = `Reload signaled, but failed to record reload status: ${err.message}`;
          console.error(chalk.red(msg));
          process.exitCode = 2;
          return;
        }
        return;
      } finally {
        await devLock.release();
      }
    }
  }

  // PAN-4888: resolve the origin/main commit this reload builds before taking
  // the lock, record it there, and build exactly it. A newer reload can then
  // replace a waiting one, and an equal or older one has nothing to add.
  let repoRoot = process.cwd();
  let targetSha: string | undefined;
  if (!options.skipBuild) {
    try {
      repoRoot = await resolvePrimaryRepoRoot(process.cwd());
      const originMainSha = await resolveOriginMainSha(repoRoot);
      if (options.green) {
        // PAN-7036: the newest commit whose CI passed. An unknown answer throws
        // into the catch below; it never falls back to the tip.
        const green = await resolveGreenTarget({ repoRoot, originMainSha, apiPort: readPlatformConfig().dashboardApiPort });
        if (green.kind === 'unchanged') {
          console.log(chalk.green(`✓ ${green.message}`));
          return 'unchanged';
        }
        console.log(chalk.dim(`  ${green.message}`));
        targetSha = green.sha;
      } else {
        targetSha = originMainSha;
      }
    } catch (error) {
      const message = `${(error as Error)?.message || String(error)} — old dashboard left running`;
      console.error(chalk.red(message));
      await recordReloadStatus(startedAt, false, message, 'failed', options.green ? GREEN_TARGET_UNKNOWN_REASON : undefined);
      process.exitCode = 1;
      return;
    }
  }

  const acquired = await acquireReloadLock(targetSha, {
    isAncestor: (ancestor, descendant) => isAncestorCommit(repoRoot, ancestor, descendant),
  });
  if (acquired.kind === 'covered') {
    console.log(chalk.green(
      `✓ A reload of origin/main ${acquired.holder.targetSha?.slice(0, 12)} is already building or waiting for approval (PID ${acquired.holder.pid}). `
      + 'It already contains origin/main ' + (targetSha ?? '').slice(0, 12) + ', so this reload has nothing to add.',
    ));
    return;
  }
  if (acquired.kind === 'refused') {
    console.error(chalk.yellow(acquired.message));
    await recordReloadStatus(startedAt, false, acquired.message);
    process.exitCode = 2;
    return;
  }
  const lock = acquired.lock;
  // PAN-7173: true only while the second --green check runs, so a later restart failure keeps its own wording.
  let greenTargetUnknown = false;

  try {
    const config = readPlatformConfig();
    // PAN-7036: taking the lock can wait 20 minutes. Another reload may have
    // deployed a newer build meanwhile, or a CI re-run of the target may have
    // failed.
    if (options.green && targetSha) {
      greenTargetUnknown = true;
      const stop = await recheckGreenTarget({ repoRoot, apiPort: config.dashboardApiPort }, targetSha);
      greenTargetUnknown = false;
      if (stop) {
        console.log(chalk.green(`✓ ${stop}`));
        return 'unchanged';
      }
    }
    let deployment: DashboardDeployment | null = null;
    let activation: DashboardDeploymentActivation | null = null;
    // PAN-7253: this process is the old version; the new one knows how its server starts.
    let buildLauncher: string | null = null;
    const previousBundle = readActiveDashboardBundle();
    if (!options.skipBuild) {
      try {
        const generationRoots = dashboardDeploymentRoots();
        await sweepDashboardDeployments(repoRoot, [
          ...generationRoots,
          ...(previousBundle ? [previousBundle.deployRoot] : []),
        ]);
        const liveRoots = await liveDashboardDeploymentRoots();
        const recordedRoot = previousBundle?.deployRoot ?? null;
        const hardRoots = liveRoots.filter((entry) => entry.hard);
        if (recordedRoot && hardRoots.length > 0
          && !hardRoots.some((entry) => resolve(entry.root) === resolve(recordedRoot))) {
          console.warn(chalk.yellow(
            `Active-deployment record says ${recordedRoot} but the dashboard runs from ${hardRoots.map((entry) => entry.root).join(', ')} — trusting the live processes (PAN-3329).`,
          ));
        }
        const nextDeployRoot = selectDashboardDeploymentRoot(recordedRoot, liveRoots);
        const targetOccupants = liveRoots.find((entry) => resolve(entry.root) === resolve(nextDeployRoot));
        if (targetOccupants) {
          console.warn(chalk.yellow(
            `Deploy target ${nextDeployRoot} still hosts stray processes (they keep running on in-memory modules): ${targetOccupants.processes.map((proc) => `pid ${proc.pid} ${proc.entrypoint}`).join(', ')}`,
          ));
        }
        deployment = await buildDashboardFromOriginMain(repoRoot, {
          deploymentRoot: () => nextDeployRoot,
          targetSha,
        });
        const deployedMtime = dashboardBundleMtimeMs(deployment.serverPath);
        if (deployedMtime <= 0) {
          throw new Error(`Build did not create ${deployment.serverPath}`);
        }
        // A deployment that cannot run the PTY supervisor cannot spawn a
        // conversation or a Claude Code agent, yet it serves HTTP happily — so
        // the ordinary health check stays green while a core operator surface
        // is dead (PAN-3172). Fail before any traffic moves onto it.
        const supervisorFailure = supervisorDeploymentFailure(deployment.deployRoot);
        if (supervisorFailure) throw new Error(supervisorFailure);
        // The same trap one layer down: the server bundle's own externals have
        // to resolve from the generation, or the switchover hands traffic to a
        // deployment that dies on ERR_MODULE_NOT_FOUND at boot (PAN-3264).
        const serverBootFailure = dashboardServerBootFailure(deployment.serverPath);
        if (serverBootFailure) throw new Error(serverBootFailure);
        buildLauncher = await findBuildLauncher(deployment.serverPath);
        console.log(chalk.dim(buildLauncher
          ? '  The new build starts its server itself.'
          : '  The new build has no launcher that runs; this version of pan starts its server.'));
        await writeActiveDashboardBundle({
          repoRoot,
          deployRoot: deployment.deployRoot,
          serverPath: deployment.serverPath,
        });
        try {
          activation = await activateDashboardDeployment(repoRoot, deployment);
        } catch (error) {
          await writeActiveDashboardBundle(previousBundle).catch(() => undefined);
          throw error;
        }
      } catch (error) {
        if (deployment) {
          await removeDashboardDeployment(repoRoot, deployment.deployRoot);
        }
        const message = (error as Error)?.message || String(error);
        const reloadError = message.includes('old dashboard left running')
          ? message
          : `${message} — old dashboard left running`;
        console.error(chalk.red(reloadError));
        await recordReloadStatus(startedAt, false, reloadError);
        process.exitCode = 1;
        return;
      }
    }

    // Everything above is ungated: a build changes nothing the operator can see.
    // The restart below is voluntary, so it waits for the operator's approval
    // first (PAN-3729) and may find that an approved restart already happened.
    await progress('awaiting-approval');
    const postMergeIssue = process.env.OVERDECK_RESTART_INITIATOR === 'merge-step0'
      ? process.env.OVERDECK_ISSUE_ID
      : undefined;
    const gateKind = postMergeIssue ? 'deploy' : 'reload';
    const gate = await waitForRestartApproval({
      requesterId: restartGateRequesterId(gateKind, postMergeIssue),
      kind: gateKind,
      reason: postMergeIssue
        ? `post-merge deploy for ${postMergeIssue}`
        : 'pan reload — put the freshly built dashboard live',
      ...(deployment?.builtSha ? { builtSha: deployment.builtSha } : {}),
    }, { shouldYield: () => reloadSupersedeDetail() });
    if (!gate.proceed && gate.reason === 'superseded') {
      // PAN-4888: a newer reload builds a newer origin/main. Record no status:
      // this is not a failure.
      const runningCommit = deployment?.builtSha
        ? await readRunningBuildCommit(config.dashboardApiPort)
        : null;
      if (deployment && runningCommit === deployment.builtSha) {
        // Another restart already put this build live: it is the running
        // server's code, so keep it exactly as the satisfied branch does.
        await activation?.commit();
        const repointError = await promoteGeneration(deployment, { restartSupervisor: true });
        if (repointError) {
          await recordReloadStatus(startedAt, false, repointError);
          process.exitCode = 1;
          return;
        }
        await sweepDashboardDeployments(repoRoot, dashboardDeploymentRoots()).catch(() => undefined);
        console.log(chalk.green(`✓ Stepped aside — ${gate.detail}. Another restart already put this build live, so it stays.`));
        return 'superseded';
      }
      // Undo this build the way a failed restart does, so the record and dist/
      // never name a build that will not run.
      await writeActiveDashboardBundle(previousBundle).catch(() => undefined);
      await activation?.rollback();
      if (deployment) await removeDashboardDeployment(repoRoot, deployment.deployRoot);
      console.log(chalk.green(`✓ Stepped aside — ${gate.detail}. Nothing was restarted; this build was discarded.`));
      return 'superseded';
    }
    if (!gate.proceed) {
      // Same disposition as a restart that left the old dashboard running: the
      // build is good and stays the recorded active deployment, so whichever
      // server is running now (or next boots) runs it. Nothing is rolled back,
      // and no restart status is recorded — the requester that actually
      // restarted recorded its own.
      await activation?.commit();
      if (deployment) {
        const repointError = await promoteGeneration(deployment, { restartSupervisor: true });
        if (repointError) {
          await recordReloadStatus(startedAt, false, repointError);
          process.exitCode = 1;
          return;
        }
        await sweepDashboardDeployments(repoRoot, dashboardDeploymentRoots()).catch(() => undefined);
      }
      console.log(chalk.green('✓ Reload complete — another approved restart already replaced the dashboard, so this one restarted nothing'));
      console.log(chalk.dim(`  ${gate.detail}; this build is the recorded active deployment.`));
      return;
    }
    // The approval wait is unbounded, so the pre-wait clock would report a
    // reload that "took" as long as the operator was away from the dashboard.
    await progress('restarting');
    startedAt = Date.now();

    // PAN-3899: a reload replaces the server; it keeps the running server's
    // resume gate instead of re-choosing it. Deacon is not carried: it is always
    // on, because a Deacon-off server is a peer and cannot hold the host port
    // (`--no-deacon` is refused above). The resolved state is stamped into the
    // spawn env verbatim, so a stray OVERDECK_DISABLE_DEACON in the invoking
    // shell cannot turn the replacement into a peer either. Explicit
    // `--resume`/`--no-resume` still win.
    const running = await readRunningDashboardBootGates(config.dashboardApiPort, repoRoot);
    const resumeFlag = options.resume;
    const bootGates: BootGateState = {
      deacon: { enabled: true, source: options.deacon === true ? 'flag' : 'default' },
      resume: resumeFlag !== undefined
        ? { enabled: resumeFlag, source: 'flag' }
        : running.gates?.resume ?? { enabled: true, source: 'default' },
    };
    console.log(chalk.dim(`  Boot gates: ${formatBootGateState(bootGates)}`));
    if (resumeFlag !== undefined) {
      console.log(chalk.dim('  Resume gate set by --resume/--no-resume.'));
    } else if (running.gates) {
      console.log(chalk.dim('  Resume gate carried from the running dashboard.'));
    } else {
      console.log(chalk.yellow(
        `  Could not read the running dashboard's resume gate (${running.reason}); using the default (resume=on).`,
      ));
    }

    let restartResult: DashboardRestartResult;
    try {
      await lock.refresh();
      // This durable entry must land before restartDashboard sends SIGTERM. If
      // persistence fails, abort while the old dashboard is still running.
      await recordReloadStatus(startedAt, false, undefined, 'stopping');
      restartResult = await restartDashboard(config, () => buildLauncher && deployment
        ? startWithBuildLauncher(buildLauncher, { serverPath: deployment.serverPath, repoRoot, bootGates })
        : spawnDashboardDetached(config, { bootGates, serverPath: deployment?.serverPath, repoRoot }), {
        healthTimeoutMs,
        expectedIdentity: { repoRoot, mode: 'primary' },
      });
    } catch (error) {
      if (deployment) {
        if (leavesDashboardRunning(error)) {
          // PAN-3128: the new server is alive (a slow boot may still finish, or
          // it is there to inspect) and executes from this generation, so the
          // generation stays the active deployment and the CLI follows it.
          await activation?.commit();
          // The new server is alive but unverified: move the link and the CLI
          // with the generation, but leave the supervisor running (PAN-5729).
          await promoteGeneration(deployment, { restartSupervisor: false });
          await sweepDashboardDeployments(repoRoot, dashboardDeploymentRoots()).catch(() => undefined);
        } else {
          // Any other failure, including a new server that exited before it
          // became healthy (PAN-3899), is never promoted: the previous bundle
          // stays the recorded deployment, the primary `dist/` goes back to it,
          // and the global CLI is not repointed.
          await writeActiveDashboardBundle(previousBundle).catch(() => undefined);
          await activation?.rollback();
          await removeDashboardDeployment(repoRoot, deployment.deployRoot);
          await sweepDashboardDeployments(repoRoot, [
            ...dashboardDeploymentRoots(),
            ...(previousBundle ? [previousBundle.deployRoot] : []),
          ]).catch(() => undefined);
        }
      }
      throw error;
    }

    await activation?.commit();
    if (deployment) {
      // PAN-3538: the deploy contract includes the CLI — a healthy new server
      // with a stale global `pan` means every spawn still runs the previous
      // build, so a failed repoint fails the reload loudly. PAN-5729: the
      // supervisor follows the dashboard onto the new build the same way.
      const repointError = await promoteGeneration(deployment, { restartSupervisor: true });
      if (repointError) {
        await recordReloadStatus(startedAt, false, repointError);
        process.exitCode = 1;
        return;
      }
      await sweepDashboardDeployments(repoRoot, dashboardDeploymentRoots()).catch(() => undefined);
    }
    await recordReloadStatus(startedAt, true);
    console.log(chalk.green(restartResult.ownershipVerified
      ? '✓ Dashboard reloaded and healthy'
      : '✓ Dashboard reloaded and healthy — ownership unverified: could not resolve the spawned server pid'));
  } catch (error) {
    const message = error instanceof StageError
      ? `[${error.failure.stage}] ${error.failure.reason}`
      : (error as Error)?.message || String(error);
    if (error instanceof StageError) {
      console.error(chalk.red(`✗ ${message}`));
    } else {
      console.error(chalk.red('✗ Reload failed:'), message);
    }
    await recordReloadStatus(startedAt, false, message, 'failed', greenTargetUnknown ? GREEN_TARGET_UNKNOWN_REASON : undefined);
    process.exitCode = 1;
  } finally {
    await lock.release();
  }
}
