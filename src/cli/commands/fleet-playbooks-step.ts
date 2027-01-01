/**
 * The playbooks in `pan sync` and `pan context validate` (PAN-8214). Both check every playbook, and sync also writes the list for
 * the harnesses. Neither prints anything when there is none.
 */
import chalk from 'chalk';

import type { LoadedPlaybooks } from '../../lib/fleet/playbooks-load.js';
import { loadAllPlaybooks, originText, writePlaybookTables } from '../../lib/fleet/playbooks-table.js';
import { readPolicyDirectory } from '../../lib/fleet/policy-apply.js';
import type { FleetPolicyStepOptions, FleetPolicyStepResult } from './fleet-policy-step.js';

export async function fleetPlaybooksStep(log: (line: string) => void, { write, directory = readPolicyDirectory }: FleetPolicyStepOptions): Promise<FleetPolicyStepResult> {
  const count = { errors: 0, warnings: 0, done: true };
  const shown = new Set<string>();
  /** The operator's playbooks count in each project too. */
  const once = (line: string): boolean => !shown.has(line) && shown.add(line) !== undefined;
  const show = ({ playbooks, problems }: LoadedPlaybooks): void => {
    for (const { severity, file, line, column, message } of problems) {
      const text = `${file}:${line}:${column} ${message}`;
      if (!once(text)) continue;
      const isError = severity === 'error';
      count[isError ? 'errors' : 'warnings'] += 1;
      log(`  ${isError ? chalk.red('error') : chalk.yellow('warning')} ${chalk.cyan('playbook')}: ${text}`);
    }
    for (const { id, version, origin } of playbooks) {
      const text = version ? chalk.green(`✓ Playbook ${id} (${origin.kind === 'project' ? origin.projectKey : originText(origin)}): version ${version.revision}`) : null;
      if (text !== null && once(text)) log(text);
    }
  };
  try {
    for (const loaded of write ? await writePlaybookTables(directory) : await loadAllPlaybooks(directory)) show(loaded);
  } catch (error) {
    count.errors += 1;
    count.done = false;
    log(chalk.red(`✗ The playbooks could not be checked: ${error instanceof Error ? error.message : String(error)}`));
  }
  return count;
}
