/**
 * The fleet policy in `pan sync` and `pan context validate` (PAN-8209). Both check every `fleet.yaml`, and sync also writes the
 * ownership table for the harnesses. Neither prints anything when there is no file.
 */
import chalk from 'chalk';

import { placeOf, type PolicyTarget } from '../../lib/fleet/policy-compile.js';
import { loadPolicies, writePolicyTables } from '../../lib/fleet/policy-table.js';

async function readDirectory(): Promise<PolicyTarget[]> {
  const { buildTargetDirectory } = await import('../../dashboard/server/services/agent-directory-targets.js');
  return buildTargetDirectory().policyTargets();
}

export interface FleetPolicyStepOptions {
  write: boolean;
  directory?: () => Promise<readonly PolicyTarget[]>;
}

export interface FleetPolicyStepResult {
  errors: number;
  warnings: number;
  /** False when the files could not be checked or the table not written. An error in a policy is no failure: its table says so. */
  done: boolean;
}

export async function fleetPolicyStep(log: (line: string) => void, { write, directory = readDirectory }: FleetPolicyStepOptions): Promise<FleetPolicyStepResult> {
  const count = { errors: 0, warnings: 0, done: true };
  try {
    const shown = new Set<string>();
    for (const { scope, problems, revision } of write ? await writePolicyTables(directory) : (await loadPolicies(directory)).loaded) {
      const name = scope.projectKey ?? 'operator';
      const errors = problems.filter(({ severity }) => severity === 'error');
      for (const problem of problems) {
        const line = `${placeOf(problem) ?? ''} ${problem.message}`.trim();
        // The operator's file is part of the policy of each project.
        if (shown.has(line)) continue;
        shown.add(line);
        const isError = problem.severity === 'error';
        count[isError ? 'errors' : 'warnings'] += 1;
        log(`  ${isError ? chalk.red('error') : chalk.yellow('warning')} ${chalk.cyan('fleet policy')}: ${line}`);
      }
      log(errors.length > 0
        ? chalk.red(`✗ Fleet policy (${name}): ${errors.length} error(s). ${errors.some(({ task }) => task === null) ? 'No delegation starts' : 'Work of these kinds does not start'} until this is corrected.`)
        : chalk.green(`✓ Fleet policy (${name}): version ${revision}`));
    }
  } catch (error) {
    count.errors += 1;
    count.done = false;
    log(chalk.red(`✗ The fleet policy could not be checked: ${error instanceof Error ? error.message : String(error)}`));
  }
  return count;
}
