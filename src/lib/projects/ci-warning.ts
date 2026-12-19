import { join } from 'node:path';

import { emitActivityEntryOncePortable } from '../activity-logger.js';
import { getRepoForge } from '../project-repos.js';
import type { ProjectConfig } from '../projects.js';
import { detectGitHubRepoCi, type RepoCiPresence } from './ci-presence.js';
import { defaultInferProjectTrackerDeps, githubRepoFromRemoteUrl } from './infer-tracker.js';

export const NO_CI_CONSEQUENCE =
  'PRs in this project report no checks, so the merge gate will not merge them automatically until a CI workflow runs on pull requests.';

/** FR-6: the exact warning text for a GitHub repo with no CI. */
export function noCiWarning(projectName: string, slug: string): string {
  return `Project ${projectName} (${slug}) has no CI: GitHub lists no workflow under .github/workflows and its default branch reports no checks. ${NO_CI_CONSEQUENCE}`;
}

export interface ProjectCiWarningDeps {
  readOriginUrl(path: string): Promise<string | null>;
  detect(slug: string): Promise<RepoCiPresence>;
  emit(options: { id: string; source: 'dashboard'; level: 'warn'; audience: 'feed'; message: string }): Promise<unknown>;
}

export const defaultProjectCiWarningDeps: ProjectCiWarningDeps = {
  readOriginUrl: defaultInferProjectTrackerDeps.readOriginUrl,
  detect: detectGitHubRepoCi,
  // A lazy reference, not `emit: emitActivityEntryOncePortable`: a static read of that
  // binding at module-eval time breaks any caller whose activity-logger.js mock omits it
  // (e.g. fleet-connector.test.ts), even when it never calls collectProjectCiWarnings.
  emit: (options) => emitActivityEntryOncePortable(options),
};

/** The directories of a project's GitHub repos to check: itself, or each eligible polyrepo member. */
function githubRepoDirectories(config: ProjectConfig): string[] {
  if (config.workspace?.type !== 'polyrepo') return [config.path];
  return (config.workspace.repos ?? [])
    .filter((repo) => repo.ci !== 'none' && getRepoForge(repo, config) === 'github')
    .map((repo) => join(config.path, repo.path));
}

/** FR-4/FR-5: one warning per GitHub repo of the project that has no CI. Never throws. */
export async function collectProjectCiWarnings(
  key: string,
  config: ProjectConfig,
  deps: ProjectCiWarningDeps = defaultProjectCiWarningDeps,
): Promise<string[]> {
  const warnings: string[] = [];
  try {
    const seen = new Set<string>();
    for (const dir of githubRepoDirectories(config)) {
      const origin = await deps.readOriginUrl(dir);
      if (!origin) continue;
      const slug = githubRepoFromRemoteUrl(origin);
      if (!slug) continue;
      // GitHub repository names are case-insensitive; `slug` keeps its spelling for display.
      const repoId = slug.toLowerCase();
      if (seen.has(repoId)) continue;
      seen.add(repoId);

      const presence = await deps.detect(slug);
      if (presence !== 'absent') continue;

      const message = noCiWarning(config.name, slug);
      warnings.push(message);
      try {
        await deps.emit({ id: `project-no-ci:${key}:${repoId}`, source: 'dashboard', level: 'warn', audience: 'feed', message });
      } catch {
        // NFR-1: the activity feed is best-effort; the warning is still returned.
      }
    }
  } catch {
    // NFR-1: the check never fails or blocks setup.
  }
  return warnings;
}
