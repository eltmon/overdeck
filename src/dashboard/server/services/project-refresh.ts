/**
 * PAN-7680: checks one project now, because a person asked.
 *
 * `refresh()` of the local GitHub state also resolves when GitHub was not asked
 * at all: offline, or right after a failure. So only a newer time of a fact
 * proves a check, never a promise that resolved.
 */
import type { ProjectFreshness } from '@overdeck/contracts';

import { gitHubLocalStateForDisplay } from '../../../lib/github-state/local-state.js';
import { withDeliberateLane } from '../../../lib/network/network-call.js';
import { issueTrackerOf } from '../../../lib/project-tracker-type.js';
import { listProjectsAsync } from '../../../lib/projects.js';
import { settleWithin } from '../../../lib/time-limit.js';
import { getSharedIssueService } from './issue-service-singleton.js';
import { readProjectFreshness } from './project-freshness.js';
import { projectRepositories } from './project-repositories.js';
import { enqueueProjectResourceRefresh } from './project-resource-refresh-queue.js';

/** Two early pulses are at least 30 seconds apart. */
export const PROJECT_REFRESH_LIMIT_MS = 45_000;

export interface ProjectRefreshAnswer {
  project: ProjectFreshness;
  /** Every repository, or the tracker of a project without one, was checked. */
  refreshed: boolean;
}

const defaultDeps = {
  listProjects: listProjectsAsync,
  projectRepositories,
  localState: gitHubLocalStateForDisplay,
  issues: () => getSharedIssueService() as Pick<ReturnType<typeof getSharedIssueService>, 'invalidateTracker' | 'issuesChecked' | 'readCold'>,
  scanDetails: enqueueProjectResourceRefresh,
  freshness: () => readProjectFreshness(Date.now(), { fresh: true }),
};
export type ProjectRefreshDeps = typeof defaultDeps;

async function refresh(key: string, deps: ProjectRefreshDeps): Promise<ProjectRefreshAnswer | null> {
  const config = (await deps.listProjects()).find((project) => project.key === key)?.config;
  if (!config) return null;
  const repositories = (await deps.projectRepositories()).get(key) ?? [];
  const tracker = issueTrackerOf(config);
  const local = deps.localState();
  const repositoryCheckedAt = (repository: string): number | null => {
    // An empty repository has no branch. The own part can fail while the branch is answered (PAN-7902).
    const answers = [local?.defaultBranch(repository) ?? local?.openPullRequests(repository), local?.ownPullRequests?.(repository)];
    const times = answers.flatMap((answer) => (answer ? [answer.confirmedAt] : []));
    return times.length > 0 ? Math.min(...times) : null;
  };
  const checkedAt = (): Array<number | null> => (repositories.length > 0
    ? repositories.map(repositoryCheckedAt)
    : tracker === null ? [] : [deps.issues().issuesChecked(tracker, key).at]);

  const before = checkedAt();
  const asked = withDeliberateLane(() => {
    deps.scanDetails(config, 'operator-refresh');
    return Promise.allSettled([
      ...repositories.map((repository) => local?.refresh({ repository, changed: true })),
      // Its tickets, when they were never read: the poller would leave them to their turn, or to its waking (PAN-7682).
      ...(tracker === 'github' ? [deps.issues().readCold(repositories)] : []),
      ...(tracker !== null && tracker !== 'github' ? [deps.issues().invalidateTracker(tracker, { operator: true })] : []),
    ]);
  });
  await settleWithin(asked, PROJECT_REFRESH_LIMIT_MS, () => new Error('no answer in time')).catch(() => undefined);
  const after = checkedAt();
  const refreshed = after.length > 0 && after.every((at, index) => at !== null && at > (before[index] ?? 0));

  const project = (await deps.freshness()).projects.find((candidate) => candidate.key === key);
  return project ? { project, refreshed } : null;
}

const running = new Map<string, Promise<ProjectRefreshAnswer | null>>();

/** Null for a key that is not registered. A second call while the first one runs gets its answer. */
export function refreshProject(key: string, over: Partial<ProjectRefreshDeps> = {}): Promise<ProjectRefreshAnswer | null> {
  const known = running.get(key);
  if (known) return known;
  const started = refresh(key, { ...defaultDeps, ...over }).finally(() => running.delete(key));
  running.set(key, started);
  return started;
}
