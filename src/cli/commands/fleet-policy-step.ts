/** Checks every `fleet.yaml` for `pan sync` and `pan context validate` (PAN-8209). It prints nothing when there is none. */
import { existsSync } from 'node:fs';
import chalk from 'chalk';

import { fleetPolicyFile } from '../../lib/context-layers/layers.js';
import { placeOf, type PolicyTarget } from '../../lib/fleet/policy-compile.js';
import { loadPolicy, OPERATOR_SCOPE, type PolicyScope } from '../../lib/fleet/policy-load.js';
import { listProjectsSync } from '../../lib/projects.js';

async function readDirectory(): Promise<PolicyTarget[]> {
  const { buildTargetDirectory } = await import('../../dashboard/server/services/agent-directory-targets.js');
  return buildTargetDirectory().policyTargets();
}

/** The operator's policy, and each project that has a file of its own. */
export function policyScopes(): PolicyScope[] {
  const projects = listProjectsSync().filter(({ config }) => existsSync(fleetPolicyFile(config.path))).map(({ key, config }) => ({ projectKey: key, projectPath: config.path }));
  return [...(existsSync(fleetPolicyFile(null)) ? [OPERATOR_SCOPE] : []), ...projects];
}

export async function fleetPolicyStep(log: (line: string) => void, directory: () => Promise<readonly PolicyTarget[]> = readDirectory): Promise<{ errors: number; warnings: number }> {
  const count = { errors: 0, warnings: 0 };
  const scopes = policyScopes();
  if (scopes.length === 0) return count;
  // One look for all of them.
  let targets: Promise<readonly PolicyTarget[]> | undefined;
  const shown = new Set<string>();
  for (const scope of scopes) {
    const name = scope.projectKey ?? 'operator';
    try {
      const { problems, revision } = await loadPolicy(scope, () => (targets ??= directory()));
      let errors = 0;
      for (const problem of problems) {
        if (problem.severity === 'error') errors += 1;
        const line = `${placeOf(problem) ?? ''} ${problem.message}`.trim();
        // The operator's file is part of the policy of each project.
        if (shown.has(line)) continue;
        shown.add(line);
        count[problem.severity === 'error' ? 'errors' : 'warnings'] += 1;
        log(`  ${problem.severity === 'error' ? chalk.red('error') : chalk.yellow('warning')} ${chalk.cyan('fleet policy')}: ${line}`);
      }
      log(errors > 0
        ? chalk.red(`✗ Fleet policy (${name}): ${errors} error(s). ${problems.some(({ severity, task }) => severity === 'error' && task === null) ? 'No delegation starts' : 'Work of these kinds does not start'} until this is corrected.`)
        : chalk.green(`✓ Fleet policy (${name}): version ${revision}`));
    } catch (error) {
      count.errors += 1;
      log(chalk.red(`✗ Fleet policy (${name}) could not be checked: ${error instanceof Error ? error.message : String(error)}`));
    }
  }
  return count;
}
