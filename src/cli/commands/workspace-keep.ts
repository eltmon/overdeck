/** PAN-7991: `pan workspace keep` and `unkeep`, which set and clear the mark that keeps a work folder. */
import chalk from 'chalk';
import { existsSync } from 'node:fs';

import { workspacePathForIssue } from '../../lib/workspace/stack-idle-config.js';
import { removeFolderKeep, writeFolderKeep } from '../../lib/workspaces/keep-folder.js';
import { exitCli } from '../exit.js';

export interface WorkspaceKeepDeps {
  workspacePathFor: (issueId: string) => string | null;
  log: (line: string) => void;
  exit: (code: number) => Promise<never>;
}

const defaults: WorkspaceKeepDeps = { workspacePathFor: workspacePathForIssue, log: (line) => console.log(line), exit: exitCli };

async function withFolder(issueId: string, deps: Partial<WorkspaceKeepDeps>, change: (folder: string, issue: string) => string): Promise<void> {
  const { workspacePathFor, log, exit } = { ...defaults, ...deps };
  const issue = issueId.toUpperCase();
  const folder = workspacePathFor(issue);
  if (!folder || !existsSync(folder)) {
    log(chalk.red(`No work folder for ${issue}`));
    await exit(1);
    return;
  }
  log(change(folder, issue));
}

export async function workspaceKeepCommand(issueId: string, deps: Partial<WorkspaceKeepDeps> = {}): Promise<void> {
  await withFolder(issueId, deps, (folder, issue) => {
    writeFolderKeep(folder, new Date());
    return `Overdeck keeps the work folder of ${issue}. Undo with pan workspace unkeep ${issue}.`;
  });
}

export async function workspaceUnkeepCommand(issueId: string, deps: Partial<WorkspaceKeepDeps> = {}): Promise<void> {
  await withFolder(issueId, deps, (folder, issue) => (removeFolderKeep(folder)
    ? `Overdeck may remove the work folder of ${issue} again.`
    : `The work folder of ${issue} had no keep mark.`));
}
