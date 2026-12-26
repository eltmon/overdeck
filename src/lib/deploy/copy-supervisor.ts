/**
 * Move the supervisor onto the dashboard copy this CLI runs from (PAN-7119 D-6).
 *
 * The supervisor's watchdog treats a dashboard of another build as foreign
 * and restarts its own (`src/supervisor/watchdog.ts`), so before `pan restart`
 * or `pan up` starts the dashboard from a copy, a supervisor that reports
 * another build is retargeted at the copy's supervisor bundle and restarted.
 * The unit's or launch agent's working directory moves to OVERDECK_HOME too:
 * an old unit can name an npx folder that npm has since deleted.
 */

import { join } from 'node:path';

import { getBuildInfo } from './build-info.js';
import { dashboardCopyWorkingDirectory, readDashboardCopy } from './dashboard-copy.js';
import { fetchHealthBody } from './running-boot-gates.js';
import { redeploySupervisor, type SupervisorRedeployOutcome } from './supervisor-redeploy.js';

const SUPERVISOR_HEALTH_REQUEST_MS = 1_000;

export type MoveSupervisorOutcome = SupervisorRedeployOutcome | { readonly kind: 'not-a-copy' } | { readonly kind: 'current' };

export interface MoveSupervisorDeps {
  /** The copy this process runs from: its folder and working directory, or null. */
  readonly copy: () => { readonly dir: string; readonly workingDirectory: string } | null;
  readonly buildCommit: () => string | null;
  readonly supervisorPort: () => number | Promise<number>;
  readonly fetchHealth: (url: string, timeoutMs: number) => Promise<unknown>;
  readonly redeploy: typeof redeploySupervisor;
}

const defaultDeps: MoveSupervisorDeps = {
  copy: () => {
    const copy = readDashboardCopy();
    const workingDirectory = dashboardCopyWorkingDirectory();
    return copy && workingDirectory ? { dir: copy.dir, workingDirectory } : null;
  },
  buildCommit: () => getBuildInfo().buildCommit,
  // Loaded only once a copy is confirmed: most callers never need the supervisor helpers.
  supervisorPort: async () => (await import('../supervisor.js')).getSupervisorPort(),
  fetchHealth: fetchHealthBody,
  redeploy: redeploySupervisor,
};

async function runningSupervisorBuild(d: MoveSupervisorDeps): Promise<string | null> {
  try {
    const body = await d.fetchHealth(`http://127.0.0.1:${await d.supervisorPort()}/health`, SUPERVISOR_HEALTH_REQUEST_MS) as
      { ok?: unknown; buildCommit?: unknown } | null;
    return body?.ok === true && typeof body.buildCommit === 'string' ? body.buildCommit.trim() : null;
  } catch {
    return null;
  }
}

/** The warning a caller prints when the move failed; the restart goes on. */
export function supervisorMoveFailedMessage(error: string): string {
  return `The supervisor still runs another version: ${error}. Run pan restart again to move it.`;
}

/** Put a supervisor that runs another build onto this dashboard copy. Never throws. */
export async function moveSupervisorToCopy(deps: Partial<MoveSupervisorDeps> = {}): Promise<MoveSupervisorOutcome> {
  const d = { ...defaultDeps, ...deps };
  try {
    const copy = d.copy();
    if (copy === null) return { kind: 'not-a-copy' };
    const buildCommit = d.buildCommit();
    if (buildCommit !== null && (await runningSupervisorBuild(d)) === buildCommit) return { kind: 'current' };
    const supervisorBundle = join(copy.dir, 'node_modules', '@overdeck', 'core', 'dist', 'supervisor', 'server.js');
    return await d.redeploy(buildCommit ?? undefined, {
      supervisorBundle: () => supervisorBundle,
      workingDirectory: copy.workingDirectory,
    });
  } catch (error) {
    return { kind: 'skipped', reason: error instanceof Error ? error.message : String(error) };
  }
}
