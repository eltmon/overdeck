/**
 * `pan project rename-key <oldKey> <newKey> [--dry-run] [--json]` (PAN-6230
 * FR-2): rename a project's registration key and move every store keyed by
 * it. The work is in src/lib/projects/rename-key/; this module only prints.
 */
import chalk from 'chalk';

import { callDashboard, isConnectionRefused } from './dashboard-call.js';
import {
  ProjectKeyRenameError,
  renameProjectKey,
  type RenameProjectKeyResult,
} from '../../lib/projects/rename-key/index.js';

/** A gateway in front of a stopped dashboard (Traefik) answers with one of these. */
const GATEWAY_DOWN = new Set([502, 503, 504]);
const HEALTH_TIMEOUT_MS = 5_000;

/**
 * NFR-3: true when the dashboard answers `GET /api/health`. Only a request that
 * never connected, or a gateway reporting its upstream down, counts as stopped.
 * Anything else (a timeout, a dropped socket) means it may be running, so the
 * rename refuses rather than run beside a live server.
 */
export async function dashboardAnswersHealth(
  fetchHealth: () => Promise<Response> = () => callDashboard('/api/health', { method: 'GET', signal: AbortSignal.timeout(HEALTH_TIMEOUT_MS) }),
): Promise<boolean> {
  try {
    const response = await fetchHealth();
    return !GATEWAY_DOWN.has(response.status);
  } catch (error) {
    if (isConnectionRefused(error)) return false;
    throw new ProjectKeyRenameError(
      'dashboard-running',
      `could not confirm the dashboard is stopped (${error instanceof Error ? error.message : String(error)}): stop it with \`pan down\` and run the rename again`,
    );
  }
}

export interface ProjectRenameKeyOptions {
  dryRun?: boolean;
  json?: boolean;
}

function printPlan(result: RenameProjectKeyResult, dryRun: boolean): void {
  const prefix = dryRun ? 'would move ' : '';
  for (const row of result.plan.rows) {
    const detail = row.detail ? chalk.dim(` (${row.detail})`) : '';
    console.log(`${prefix}${row.step}: ${row.count}${detail}`);
    for (const note of row.notes ?? []) console.log(`  ${note}`);
  }
}

export async function projectRenameKeyCommand(
  oldKey: string,
  newKey: string,
  options: ProjectRenameKeyOptions = {},
  rename: typeof renameProjectKey = renameProjectKey,
): Promise<void> {
  const dryRun = options.dryRun === true;
  let result: RenameProjectKeyResult;
  try {
    result = await rename(oldKey, newKey, { dryRun, dashboardAnswers: () => dashboardAnswersHealth() });
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (options.json) {
      console.log(JSON.stringify({ ok: false, reason: error instanceof ProjectKeyRenameError ? error.reason : 'error', error: message }, null, 2));
    } else {
      console.error(chalk.red(message));
    }
    process.exitCode = 1;
    return;
  }

  const refused = result.plan.refusals.length > 0;
  if (refused || result.failure) process.exitCode = 1;
  if (options.json) {
    console.log(JSON.stringify({ ok: !refused && !result.failure, dryRun, ...result }, null, 2));
    return;
  }

  printPlan(result, dryRun);
  for (const refusal of result.plan.refusals) console.error(chalk.red(`refused: ${refusal}`));
  if (refused) {
    console.error(chalk.red('Nothing was changed.'));
    return;
  }
  if (dryRun) {
    console.log(chalk.dim('Dry run: nothing was changed.'));
    return;
  }
  if (result.failure) {
    console.error(chalk.red(`✗ ${result.failure.step} failed: ${result.failure.message}`));
    console.error(`Still to run: ${result.failure.remaining.join(', ')}`);
    console.error(`Re-run \`pan project rename-key ${oldKey} ${newKey}\` to finish them.`);
    return;
  }
  console.log(chalk.green(`✓ Renamed project key: ${oldKey} → ${newKey}`));
  if (result.plan.ctx.resume) console.log(chalk.dim('Resumed an earlier run.'));
}
