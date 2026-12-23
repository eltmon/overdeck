import { existsSync, readdirSync } from 'fs';
import { join } from 'path';
import { listProjectsSync } from '../projects.js';

export interface FeatureWorkspace {
  issueId: string;
  workspacePath: string;
  projectPath: string;
}

export interface ListFeatureWorkspacesOptions {
  includeSlotWorkspaces?: boolean;
}

export function listFeatureWorkspaces(options: ListFeatureWorkspacesOptions = {}): FeatureWorkspace[] {
  const includeSlotWorkspaces = options.includeSlotWorkspaces ?? true;
  const projects = listProjectsSync();
  const workspaces: FeatureWorkspace[] = [];

  for (const { config: projectConfig } of projects) {
    const workspacesRoot = join(projectConfig.path, 'workspaces');
    if (!existsSync(workspacesRoot)) continue;

    let entries: string[];
    try {
      // PAN-6944: the prefix also keeps `.members` (member worktrees of home workspaces) from becoming an issue.
      entries = readdirSync(workspacesRoot, { withFileTypes: true })
        .filter(e => e.isDirectory() && e.name.startsWith('feature-'))
        .filter(e => includeSlotWorkspaces || !/-slot-\d+$/.test(e.name))
        .map(e => e.name);
    } catch {
      continue;
    }

    for (const entry of entries) {
      workspaces.push({
        issueId: entry.replace(/^feature-/, '').toUpperCase(),
        workspacePath: join(workspacesRoot, entry),
        projectPath: projectConfig.path,
      });
    }
  }

  return workspaces;
}
