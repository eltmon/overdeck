/**
 * `pan project status-owner <key> [overdeck|tracker]` (PAN-7108 FR-10, FR-11):
 * print or change who owns a project's ticket status. The policy and the
 * setter live in `src/lib/tracker/status-owner.ts`; this module only prints.
 */
import chalk from 'chalk';

import { exitCli } from '../exit.js';
import { getProjectSync } from '../../lib/projects.js';
import {
  projectStatusOwner,
  projectStatusOwnerTracker,
  setProjectStatusOwner,
  StatusOwnerUnsupportedError,
  type StatusOwner,
} from '../../lib/tracker/status-owner.js';

export const TRACKER_LABEL: Record<string, string> = { github: 'GitHub', gitlab: 'GitLab', jira: 'Jira', linear: 'Linear', rally: 'Rally' };

function printOwner(key: string, owner: StatusOwner, tracker: string | null): void {
  console.log(owner === 'tracker'
    ? `${key}: status_owner is tracker — ${tracker ? TRACKER_LABEL[tracker] : 'the tracker'} owns this project's ticket status`
    : `${key}: status_owner is overdeck — Overdeck writes this project's ticket status`);
}

export async function projectStatusOwnerCommand(key: string, value?: string): Promise<void> {
  const project = getProjectSync(key);
  if (!project) {
    console.error(chalk.red(`Unknown project: ${key}`));
    return exitCli(1);
  }
  const tracker = projectStatusOwnerTracker(key, project);

  if (value === undefined) {
    printOwner(key, projectStatusOwner(key, project), tracker);
    return;
  }

  if (value !== 'overdeck' && value !== 'tracker') {
    console.error(chalk.red(`Invalid value: ${value}. Use "overdeck" or "tracker".`));
    return exitCli(1);
  }

  try {
    await setProjectStatusOwner(key, value);
  } catch (error) {
    if (error instanceof StatusOwnerUnsupportedError) {
      console.error(chalk.red(error.message));
      return exitCli(1);
    }
    throw error;
  }

  printOwner(key, value, tracker);
}
