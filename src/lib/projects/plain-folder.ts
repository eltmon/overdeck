/**
 * A registered project whose folder is no Git repository (PAN-8091): planning and conversations work in it, and
 * building does not, because a work agent needs a branch and a worktree.
 *
 * The rule is `.git` at the project path, as in `setup-gaps.ts`. It is not `git rev-parse`, which would find a
 * repository around the folder, such as a home directory under Git. A missing folder is not a plain folder: its own
 * error says more. A project of several repositories is none either: its root never has a `.git`. Nor is one with a
 * `workspace_command`: its own script makes the checkouts, often of repositories below the folder.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';

import { issueProjectConfig } from '../issue-project-path.js';
import type { ProjectConfig } from '../projects.js';
import { expandHome } from './path-containment.js';

export function isPlainFolderProject(project: Pick<ProjectConfig, 'path' | 'workspace' | 'workspace_command'>): boolean {
  if (project.workspace?.repos?.length || project.workspace_command) return false;
  const root = expandHome(project.path);
  return existsSync(root) && !existsSync(join(root, '.git'));
}

/** Whether the ticket runs in a plain folder. False when no project claims it. */
export function isPlainFolderIssue(issueId: string): boolean {
  const project = issueProjectConfig(issueId);
  return project !== null && isPlainFolderProject(project);
}

/** Why no agent can build the ticket, or null when its project has a repository. */
export function plainFolderBuildRefusal(issueId: string): string | null {
  const project = issueProjectConfig(issueId);
  return project && isPlainFolderProject(project)
    ? `${project.name} is a folder without Git. Planning and conversations work here. Building needs a Git repository.`
    : null;
}
