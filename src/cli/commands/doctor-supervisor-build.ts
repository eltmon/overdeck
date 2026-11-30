/**
 * PAN-5729: the supervisor must run the same build as the dashboard. `pan
 * reload` restarts it on the new build; before that fix a supervisor kept the
 * code it booted with until somebody restarted it by hand, so a merged
 * supervisor fix (#5715) was not in service. Both processes report their
 * commit on their health route.
 */

import { fetchHealthBody, readRunningBuildCommit } from '../../lib/deploy/running-boot-gates.js';
import { readPlatformConfig } from '../../lib/platform-lifecycle.js';

// Structurally identical to doctor.ts's CheckResult; re-declared (like
// doctor-cli-generation.ts) because importing it would create a module cycle.
interface CheckResult {
  name: string;
  status: 'ok' | 'warn' | 'error';
  message: string;
  fix?: string;
}

export interface SupervisorBuildCheckDeps {
  readonly dashboardApiPort?: number;
  readonly platform?: NodeJS.Platform;
  readonly fetchHealth?: (url: string, timeoutMs: number) => Promise<unknown>;
}

const NAME = 'Supervisor Build';
const HEALTH_TIMEOUT_MS = 3_000;

function restartFix(platform: NodeJS.Platform): string {
  const direct = platform === 'linux'
    ? 'systemctl --user restart overdeck-supervisor.service'
    : platform === 'darwin'
      ? 'launchctl kickstart -k gui/$(id -u)/ai.overdeck.supervisor'
      : 'pan restart --dashboard';
  return `Run: pan reload (restarts the supervisor on the deployed build), or restart it directly: ${direct}`;
}

export async function checkSupervisorBuild(deps: SupervisorBuildCheckDeps = {}): Promise<CheckResult> {
  try {
    const apiPort = deps.dashboardApiPort ?? readPlatformConfig().dashboardApiPort;
    const platform = deps.platform ?? process.platform;
    const fetchHealth = deps.fetchHealth ?? fetchHealthBody;

    const dashboardCommit = await readRunningBuildCommit(apiPort, { fetchHealth, timeoutMs: HEALTH_TIMEOUT_MS });
    if (!dashboardCommit) {
      return { name: NAME, status: 'ok', message: 'Dashboard not answering with a build commit; nothing to compare' };
    }

    const body = await fetchHealth(`http://127.0.0.1:${apiPort + 1}/health`, HEALTH_TIMEOUT_MS)
      .catch(() => null) as { ok?: unknown; buildCommit?: unknown } | null;
    if (body?.ok !== true) {
      return {
        name: NAME,
        status: 'warn',
        message: `Supervisor not answering on 127.0.0.1:${apiPort + 1}; Force Restart has no fallback while the dashboard is down`,
        fix: 'Run: pan up (starts the supervisor)',
      };
    }

    const supervisorCommit = typeof body.buildCommit === 'string' && body.buildCommit.trim() ? body.buildCommit.trim() : null;
    if (!supervisorCommit) {
      return {
        name: NAME,
        status: 'warn',
        message: `Supervisor reports no build commit, so it runs a build older than PAN-5729; the dashboard runs ${dashboardCommit.slice(0, 12)}`,
        fix: restartFix(platform),
      };
    }
    if (supervisorCommit !== dashboardCommit) {
      return {
        name: NAME,
        status: 'warn',
        message: `Supervisor runs build ${supervisorCommit.slice(0, 12)} but the dashboard runs ${dashboardCommit.slice(0, 12)}; supervisor fixes in the newer build are not in service`,
        fix: restartFix(platform),
      };
    }
    return { name: NAME, status: 'ok', message: `Supervisor and dashboard both run ${dashboardCommit.slice(0, 12)}` };
  } catch (error) {
    return { name: NAME, status: 'warn', message: `check failed: ${(error as Error).message}` };
  }
}
