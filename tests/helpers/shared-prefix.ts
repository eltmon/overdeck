/** PAN-7807: a real registry in which several projects share a prefix, and the stored homes of its tickets. */
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

import { stringify } from 'yaml';

import { forgetStoredHome, issueMembersPath } from '../../src/lib/issue-home-record.js';
import { invalidateProjectsConfigCache, PROJECTS_CONFIG_FILE, type ProjectConfig } from '../../src/lib/projects.js';

/** Writes projects.yaml and one home-only record per entry of `homes`. Returns the cleanup. */
export function seedSharedPrefix(projects: Record<string, Partial<ProjectConfig>>, homes: Record<string, string> = {}): () => void {
  mkdirSync(dirname(PROJECTS_CONFIG_FILE), { recursive: true });
  writeFileSync(PROJECTS_CONFIG_FILE, stringify({
    projects: Object.fromEntries(Object.entries(projects).map(([key, config]) => [key, { name: key, path: join('/nowhere', key), ...config }])),
  }));
  invalidateProjectsConfigCache();
  for (const [issue, home] of Object.entries(homes)) {
    mkdirSync(dirname(issueMembersPath(issue)), { recursive: true });
    writeFileSync(issueMembersPath(issue), JSON.stringify({ version: 1, issue, home, members: [] }));
    forgetStoredHome(issue);
  }
  return () => {
    rmSync(PROJECTS_CONFIG_FILE, { force: true });
    for (const issue of Object.keys(homes)) {
      rmSync(issueMembersPath(issue), { force: true });
      forgetStoredHome(issue);
    }
    invalidateProjectsConfigCache();
  };
}
