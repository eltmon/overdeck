/**
 * Commit trailer opt-out (PAN-6715).
 *
 * `projects.<key>.commit_trailers: false` stops the conversation and agent git
 * shims from adding the `Overdeck-Conversation`/`Overdeck-Agent` trailer to a
 * commit made in that project — every checkout (worktrees, subdirectories,
 * `-C`) and, for a polyrepo project, every repo in `workspace.repos[]`.
 * `commitTrailerOptOutPaths` lists the canonical repo roots this applies to;
 * `launcher-git-guard.ts` matches a target repository against the resolved
 * value by common git dir.
 */
import { isAbsolute, join } from 'node:path';
import type { ProjectsConfig } from '../projects.js';
import { loadProjectsConfigSync } from '../projects.js';
import { canonicalPath } from './path-containment.js';

export type CommitTrailerOptOut = readonly string[] | 'all';

/**
 * Canonical roots of every project (and polyrepo sub-repo) with
 * `commit_trailers: false`, sorted and de-duplicated.
 */
export function commitTrailerOptOutPaths(config: ProjectsConfig): string[] {
  const paths = new Set<string>();
  for (const project of Object.values(config.projects ?? {})) {
    if (project.commit_trailers !== false || !project.path) continue;
    const root = canonicalPath(project.path);
    paths.add(root);
    for (const repo of project.workspace?.repos ?? []) {
      if (!repo.path) continue;
      paths.add(canonicalPath(isAbsolute(repo.path) ? repo.path : join(root, repo.path)));
    }
  }
  return [...paths].sort();
}

/**
 * The opt-out value a launcher should bake into its shims. `'all'` (every
 * repository opted out) is a defensive default used when `load` throws, so a
 * broken `projects.yaml` can never widen trailer coverage.
 */
export function resolveCommitTrailerOptOut(load: () => ProjectsConfig = loadProjectsConfigSync): CommitTrailerOptOut {
  try {
    return commitTrailerOptOutPaths(load());
  } catch (error) {
    console.warn(
      `PAN-6715: failed to load projects.yaml, disabling commit trailers for every repository: ${error instanceof Error ? error.message : String(error)}`,
    );
    return 'all';
  }
}
