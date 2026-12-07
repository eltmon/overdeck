/**
 * `pan project rename-key <oldKey> <newKey> [--dry-run] [--json]` (PAN-6230
 * FR-2): rename a project's registration key and move every store keyed by
 * it. The work is in src/lib/projects/rename-key/; this module only prints.
 */
import chalk from 'chalk';

import {
  ProjectKeyRenameError,
  renameProjectKey,
  type RenameProjectKeyResult,
} from '../../lib/projects/rename-key/index.js';

export interface ProjectRenameKeyOptions {
  dryRun?: boolean;
  json?: boolean;
}

function printPlan(result: RenameProjectKeyResult, dryRun: boolean): void {
  const prefix = dryRun ? 'would move ' : '';
  for (const row of result.plan.rows) {
    const detail = row.detail ? chalk.dim(` (${row.detail})`) : '';
    console.log(`${prefix}${row.step}: ${row.count}${detail}`);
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
    result = await rename(oldKey, newKey, { dryRun });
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
