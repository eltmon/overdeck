/**
 * What `pan up` says while the dashboard server it spawned comes up: it waits for
 * the health check, says when a start is slow, and warns only when the server
 * process ended or the limit passed (PAN-8277). With Traefik enabled it then
 * waits for the Traefik-routed URL, and announces the direct localhost API port
 * when Traefik is not ready within its own bounded timeout.
 */
import chalk from 'chalk';
import {
  DASHBOARD_LOG_FILE,
  StageError,
  waitForDashboardHealth,
  waitForTraefikHealth,
} from '../lib/platform-lifecycle.js';

export const SLOW_START_NOTICE_MS = 10_000;
/** Below the 120 s that the SSH helper gives all of `pan up` (`PAN_UP_EXIT_TIMEOUT_MS`). */
export const DASHBOARD_START_LIMIT_MS = 90_000;

/** The spawned server, as its `ChildProcess` shows it: both codes stay null while it runs. */
export interface StartingServer {
  readonly pid?: number;
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | null;
}

const hasEnded = (server: StartingServer): boolean => server.exitCode !== null || server.signalCode !== null;

/** Prints the outcome. The address to open in the browser, or null when there is none to open. */
export async function reportDashboardStart(options: {
  traefikEnabled: boolean;
  traefikDomain: string;
  dashboardPort: number;
  dashboardApiPort: number;
  expectedIdentity: { repoRoot: string; mode: 'primary' | 'peer' };
  server: StartingServer;
  background: boolean;
}): Promise<string | null> {
  const { traefikEnabled, traefikDomain, dashboardPort, dashboardApiPort, server, background } = options;
  const traefikUrl = `https://${traefikDomain}`;
  const limitSeconds = DASHBOARD_START_LIMIT_MS / 1000;
  const printAddresses = (frontend: string, api: string): void => {
    console.log(`  Frontend: ${chalk.cyan(frontend)}`);
    console.log(`  API:      ${chalk.cyan(api)}`);
    if (!background) console.log(chalk.dim('\nPress Ctrl+C to stop\n'));
  };

  const startedAt = Date.now();
  let saidStillStarting = false;
  const notice = setTimeout(() => {
    if (hasEnded(server)) return;
    saidStillStarting = true;
    console.log(chalk.dim(`  Still starting. The first start can take a little longer on a slow computer. Waiting up to ${limitSeconds} seconds…`));
  }, SLOW_START_NOTICE_MS);

  try {
    await waitForDashboardHealth(dashboardApiPort, {
      timeoutMs: DASHBOARD_START_LIMIT_MS,
      expectedIdentity: options.expectedIdentity,
      expectedPid: server.pid,
      pollFailure: async () => hasEnded(server)
        ? new StageError({ stage: 'dashboard', reason: 'the server process ended' })
        : null,
    });
  } catch (error) {
    if (hasEnded(server)) {
      const end = server.signalCode === null ? `exit code ${server.exitCode}` : `signal ${server.signalCode}`;
      console.log(chalk.yellow(`⚠ Overdeck stopped while it was starting (${end}).`));
      console.log(chalk.dim('  Run `pan doctor`: it checks this computer and says what to repair. Then run `pan up` again.'));
      console.log(chalk.dim(`  Log: ${DASHBOARD_LOG_FILE}`));
      return null;
    }
    // Only the server listens, on the API port: without Traefik that is the address to try.
    const url = traefikEnabled ? traefikUrl : `http://localhost:${dashboardApiPort}`;
    console.log(chalk.yellow(`⚠ Overdeck did not answer within ${limitSeconds} seconds. It is still starting.`));
    console.log(chalk.dim(`  Wait a few minutes, then open ${url}. If the page does not open, run \`pan doctor\`: it checks this computer and says what to repair.`));
    console.log(chalk.dim(`  Log: ${DASHBOARD_LOG_FILE}`));
    console.log(chalk.dim(`  Detail: ${error instanceof Error ? error.message : String(error)}`));
    printAddresses(url, traefikEnabled ? `${traefikUrl}/api` : url);
    return null;
  } finally {
    clearTimeout(notice);
  }

  const after = saidStillStarting ? ` after ${Math.round((Date.now() - startedAt) / 1000)} s` : '';
  if (background) {
    const unverified = server.pid === undefined ? ' — ownership unverified: child pid unavailable' : '';
    console.log(chalk.green(`✓ Dashboard started in background and passed /api/health${after}${unverified}`));
  } else if (saidStillStarting) {
    console.log(chalk.green(`✓ Dashboard is ready${after}`));
  }

  let readyUrl = `http://localhost:${dashboardPort}`;
  let apiUrl = `http://localhost:${dashboardApiPort}`;
  if (traefikEnabled) {
    if (await waitForTraefikHealth(traefikDomain, { timeoutMs: 10_000 })) {
      readyUrl = traefikUrl;
      apiUrl = `${traefikUrl}/api`;
    } else {
      readyUrl = apiUrl;
      console.log(chalk.yellow(`⚠ Traefik routing warming up — use ${readyUrl} meanwhile`));
    }
  }
  printAddresses(readyUrl, apiUrl);
  return readyUrl;
}
