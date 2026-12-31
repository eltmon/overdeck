/**
 * `pan project issues-repo <key> [owner/repo]` (PAN-8091): print, set or remove the GitHub repository of a project's
 * tickets. The rules live in `src/lib/projects/issues-repo-setup.ts`; this only prints.
 */
import chalk from 'chalk';

import { exitCli } from '../exit.js';
import { getProjectSync } from '../../lib/projects.js';
import { describeIssuesRepo, issuesRepoView, IssuesRepoRefusedError, numberMeaning, setIssuesRepo } from '../../lib/projects/issues-repo-setup.js';

async function refuse(message: string): Promise<never> {
  console.error(chalk.red(message));
  return exitCli(1);
}

export async function projectIssuesRepoCommand(key: string, repository: string | undefined, options: { remove?: boolean } = {}): Promise<void> {
  const project = getProjectSync(key);
  if (!project) return refuse(`Unknown project: ${key}`);
  if (repository !== undefined && options.remove) return refuse('Give a repository or --remove, not both.');
  if (repository === undefined && !options.remove) {
    const { unsupported } = issuesRepoView(key, project);
    console.log(unsupported ?? describeIssuesRepo(key, project));
    return;
  }

  try {
    const { warning } = await setIssuesRepo(key, repository ?? null);
    const saved = getProjectSync(key) ?? project;
    console.log(chalk.green([describeIssuesRepo(key, saved), numberMeaning(key, saved)].filter(Boolean).join(' ')));
    if (warning) console.log(chalk.yellow(warning));
  } catch (error) {
    if (!(error instanceof IssuesRepoRefusedError)) throw error;
    return refuse(error.message);
  }
}
