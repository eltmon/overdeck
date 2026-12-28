import type { ProjectFreshness } from '@overdeck/contracts';

import type { ProjectStates } from '../../lib/projectFilter';
import { stillReading, useNeedsYouGaps } from '../../lib/needsYouPush';
import { useProjectsFreshness } from '../../lib/projectFreshness';
import { useFailingMains, useProjectNews } from '../../lib/projectNews';
import type { ProjectPersonal } from '../../lib/projectPersonal';
import { useAgentsWorking } from '../../lib/selectors/agentsWorking';
import { useNeedsYouItems } from '../../lib/selectors/needsYou';
import type { ProjectData } from '../CommandDeck/projectsData';

export interface KnownProjects {
  states: ProjectStates;
  freshness: ReadonlyMap<string, ProjectFreshness>;
  /** Now, on the server's clock. */
  nowMs: number;
}

const countByProject = (rows: ReadonlyArray<{ projectKey?: string }>): Map<string, number> => {
  const counts = new Map<string, number>();
  for (const { projectKey } of rows) if (projectKey) counts.set(projectKey, (counts.get(projectKey) ?? 0) + 1);
  return counts;
};

/** PAN-7684: what the dashboard already knows of each project, by registry key. Nothing here makes the server check a project. */
export function useProjectStates(projects: readonly ProjectData[], { stars, lastUsed, asleep, tags }: ProjectPersonal): KnownProjects {
  const needsYou = useNeedsYouItems();
  // PAN-7795: no number before every source has answered.
  const needsMe = countByProject(stillReading(useNeedsYouGaps()) ? [] : needsYou);
  const working = countByProject(useAgentsWorking().rows);
  const { byKey: news } = useProjectNews(projects.length > 0);
  const failingMain = useFailingMains();
  const { projects: checked, nowMs } = useProjectsFreshness(projects.length > 0);
  const freshness = new Map(checked.map((project) => [project.key, project]));
  const states = new Map(projects.map(({ key }) => {
    const known = news.get(key);
    return [key, {
      needsMe: needsMe.get(key) ?? 0,
      working: working.get(key) ?? 0,
      mainFailing: known !== undefined && failingMain(known) !== null,
      isNew: (known?.merges?.count ?? 0) > 0,
      starred: stars.has(key),
      asleep: asleep[key] !== undefined,
      tags: tags[key] ?? [],
      lastUsedAt: lastUsed[key] ?? 0,
    }];
  }));
  return { states, freshness, nowMs };
}
