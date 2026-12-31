import { spawn } from 'child_process';
import { mkdir, open } from 'fs/promises';
import { dirname, join } from 'path';
import chalk from 'chalk';

import { getOverdeckHome } from '../lib/paths.js';

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Where the detached `pan sync --if-changed` that `pan up` starts writes its output. */
export function deferredSyncLogPath(overdeckHome: string = getOverdeckHome()): string {
  return join(overdeckHome, 'logs', 'sync.log');
}

/**
 * Start `pan sync --if-changed` detached, appending its output to
 * `~/.overdeck/logs/sync.log` — the first sync after a deploy runs the whole
 * Herdr pass (config, reload, update decision, integration installs), and its
 * warnings must be readable somewhere (PAN-3956 review finding 5).
 */
export async function spawnDeferredSync(config: {
  selfCli: string;
  logPath?: string;
  spawnImpl?: typeof spawn;
}): Promise<string> {
  const logPath = config.logPath ?? deferredSyncLogPath();
  await mkdir(dirname(logPath), { recursive: true });
  const log = await open(logPath, 'a');
  try {
    await log.write(`\n--- pan sync --if-changed (started by pan up) ${new Date().toISOString()} ---\n`);
    const child = (config.spawnImpl ?? spawn)(process.execPath, [config.selfCli, 'sync', '--if-changed'], {
      detached: true,
      stdio: ['ignore', log.fd, log.fd],
    });
    child.on('error', () => { /* non-fatal: sync is best-effort */ });
    child.unref();
  } finally {
    await log.close();
  }
  return logPath;
}

/**
 * PAN-3956 D7: make sure this home's Herdr session server runs. `pan up` calls
 * this BEFORE it starts the dashboard, so the dashboard's pane inventory finds
 * a server at boot (review finding 8). `pan sync --if-changed` returns before
 * any step when its inputs are unchanged, so this cannot be left to it. Never
 * installs, updates, or restarts anything: the dashboard installs a missing
 * Herdr when it starts (PAN-6557). `host` describes that dashboard process.
 * `pan restart --full` calls it too (PAN-7054). Resolves to null, or to why the
 * server is not running.
 */
export async function ensureHerdrBeforeDashboard(
  host: { readonly uid: number | undefined; readonly env: NodeJS.ProcessEnv } = { uid: process.getuid?.(), env: process.env },
): Promise<string | null> {
  try {
    const { ensureHerdr, isHerdrSetupSkipped } = await import('../lib/herdr-setup/ensure.js');
    const { automaticInstallAllowed } = await import('../lib/setup-installer.js');
    const { HERDR_DOWN_HINT } = await import('./herdr-report.js');
    const herdr = await ensureHerdr({ mode: 'up' });
    if (isHerdrSetupSkipped(herdr)) {
      console.log(chalk.dim(herdr.skipped));
    } else if (herdr.server.running) {
      console.log(chalk.green(`✓ Herdr session server '${herdr.session}' running (${herdr.server.managedBy ?? 'unknown'})`));
      for (const warning of herdr.warnings) console.log(chalk.dim(`  ⚠ ${warning}`));
    } else if (herdr.binary?.action === 'missing' && automaticInstallAllowed({ session: herdr.session, ...host })) {
      console.log(chalk.dim('Herdr is not installed yet; the dashboard installs it when it starts.'));
      return 'Herdr is not installed yet; the dashboard installs it when it starts';
    } else {
      const state = herdr.server.stateUnknown ? 'state unknown' : 'not running';
      console.log(chalk.yellow(`⚠ Herdr session server ${state}: ${herdr.server.reason ?? 'unknown reason'}`));
      for (const warning of herdr.warnings) console.log(chalk.dim(`  ⚠ ${warning}`));
      console.log(chalk.dim(`  ${herdr.server.hint ?? HERDR_DOWN_HINT}`));
      return `Herdr session server ${state}: ${herdr.server.reason ?? 'unknown reason'}`;
    }
    return null;
  } catch (error: unknown) {
    console.log(chalk.yellow('⚠ Failed to verify the Herdr session server:'), errorMessage(error));
    return `could not verify the Herdr session server: ${errorMessage(error)}`;
  }
}

export async function startPostLaunchSidecars(config: {
  selfCli: string;
  projectRoot: string;
}): Promise<void> {
  await (await import('./pan-path-step.js')).ensurePanCommandForLaunch();

  try {
    const { cliproxyWaitsForModel, startCliproxy, CLIPROXY_PORT } = await import('../lib/cliproxy.js');
    if (!cliproxyWaitsForModel()) {
      console.log(chalk.dim('Starting CLIProxyAPI sidecar (GPT subscription router)...'));
      await startCliproxy();
      console.log(chalk.green(`✓ CLIProxyAPI listening on http://127.0.0.1:${CLIPROXY_PORT}`));
    }
  } catch (error: unknown) {
    console.log(chalk.yellow('⚠ Failed to start CLIProxyAPI sidecar:'), errorMessage(error));
    console.log(chalk.dim('  GPT subscription agents will not work until this is resolved.'));
  }

  try {
    const { startSmeeProcess } = await import('../lib/smee.js');
    console.log(chalk.dim('\nStarting smee-client webhook relay...'));
    startSmeeProcess();
  } catch (error: unknown) {
    console.log(chalk.yellow('⚠ Failed to start smee-client:'), errorMessage(error));
    console.log(chalk.dim('  Webhook relay unavailable — GitHub events will use polling fallback'));
  }

  try {
    const { loadConfigSync } = await import('../lib/config-yaml.js');
    const { startTtsDaemon } = await import('../lib/tts-daemon.js');
    const ttsConfig = loadConfigSync().config.tts;
    if (ttsConfig.daemonAutoStart) {
      console.log(chalk.dim('\nStarting Qwen TTS daemon...'));
      const result = await startTtsDaemon({ config: ttsConfig, detach: true, timeoutMs: 30_000 });
      if (result.ok) {
        console.log(chalk.green(`✓ Qwen TTS daemon listening on http://${ttsConfig.daemonHost}:${ttsConfig.daemonPort}`));
      } else {
        console.log(chalk.yellow('⚠ Failed to start Qwen TTS daemon:'), result.error ?? result.status?.error ?? 'unknown error');
      }
    }
  } catch (error: unknown) {
    console.log(chalk.yellow('⚠ Failed to evaluate Qwen TTS daemon auto-start:'), errorMessage(error));
  }

  // The Herdr session server is ensured before the dashboard starts:
  // ensureHerdrBeforeDashboard (called from `pan up`).

  await startSupervisorSidecar();

  try {
    const logPath = await spawnDeferredSync({ selfCli: config.selfCli });
    console.log(chalk.dim(`Context and Herdr sync running in background — output in ${logPath}`));
  } catch (error: unknown) {
    console.log(chalk.yellow('⚠ Could not start deferred context sync (non-fatal):'), errorMessage(error));
  }
}

/**
 * The supervisor: the systemd user unit when available, else the launchd agent
 * `pan connect` loaded on a Mac (PAN-4656), else a plain process. Never throws.
 */
export async function startSupervisorSidecar(): Promise<void> {
  try {
    const { startSupervisorProcess, getSupervisorPort } = await import('../lib/supervisor.js');
    const { startSupervisorUnitIfAvailable, SUPERVISOR_UNIT_NAME } = await import('../lib/systemd.js');
    const { isSupervisorAgentLoaded, SUPERVISOR_AGENT_LABEL } = await import('../lib/launchd.js');
    const onWarning = (message: string) => console.log(chalk.dim(`  ⚠ ${message}`));
    // PAN-5729: create the stable deployment link first, so the bundle path
    // the unit or process gets is never a generation `pan reload` rebuilds.
    try {
      const { ensureCurrentDeployment } = await import('../lib/deploy/current-deployment.js');
      await ensureCurrentDeployment();
    } catch (error: unknown) {
      onWarning(`Could not create the supervisor deployment link: ${errorMessage(error)}`);
    }
    if (await startSupervisorUnitIfAvailable({ onWarning })) {
      console.log(chalk.green(`✓ Supervisor managed by ${SUPERVISOR_UNIT_NAME}`));
    } else if (process.platform === 'darwin' && (await isSupervisorAgentLoaded()).loaded) {
      console.log(chalk.green(`✓ Supervisor managed by launchd agent ${SUPERVISOR_AGENT_LABEL}`));
    } else {
      startSupervisorProcess();
      console.log(chalk.green(`✓ Supervisor listening on http://127.0.0.1:${getSupervisorPort()}`));
    }
    // PAN-7119 D-6: a supervisor of another build moves onto this dashboard copy.
    const { moveSupervisorToCopy, supervisorMoveFailedMessage } = await import('../lib/deploy/copy-supervisor.js');
    const moved = await moveSupervisorToCopy();
    if (moved.kind === 'failed') onWarning(supervisorMoveFailedMessage(moved.error));
  } catch (error: unknown) {
    console.log(chalk.yellow('⚠ Failed to start supervisor:'), errorMessage(error));
    console.log(chalk.dim('  Force Restart will only work via the Electron bridge or while dashboard is responding.'));
  }
}
