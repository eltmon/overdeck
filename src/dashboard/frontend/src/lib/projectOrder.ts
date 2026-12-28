/**
 * PAN-7679: the one order of a project list, for the switcher, Home's project
 * chip and Home's Projects grid: Starred, then Used lately, then the rest by
 * owner. No project is in two sections, and a section always has projects.
 */
import { groupProjectsByOwner, type OwnedProject } from '../components/sidebar/projectOwners';

/** Above this many projects a menu shows the search, and a list shows Used lately: below it, Used lately would repeat the whole list. */
export const PROJECT_FILTER_THRESHOLD = 8;

const USED_LATELY_LIMIT = 8;

/** How many starred projects a list shows before its "more" button. */
export const STARRED_LIMIT = 60;

export interface ProjectSection<T> {
  id: 'starred' | 'used' | 'owner';
  /** Only for `owner`: null for the projects without an owner, or when all have the same one. */
  owner: string | null;
  projects: T[];
}

export const SECTION_TITLES = { starred: 'Starred', used: 'Used lately', owner: 'Other projects' } as const;

export function arrangeProjects<T extends OwnedProject & { key: string; name: string }>(
  projects: readonly T[],
  personal: { stars: ReadonlySet<string>; lastUsed: Readonly<Record<string, number>> },
): ProjectSection<T>[] {
  const usedAt = (project: T) => personal.lastUsed[project.key] ?? 0;
  const byName = (a: T, b: T) => a.name.localeCompare(b.name);
  const starred = projects.filter((project) => personal.stars.has(project.key)).sort(byName);
  const unstarred = projects.filter((project) => !personal.stars.has(project.key));
  const used = projects.length > PROJECT_FILTER_THRESHOLD
    ? unstarred.filter((project) => usedAt(project) > 0).sort((a, b) => usedAt(b) - usedAt(a) || byName(a, b)).slice(0, USED_LATELY_LIMIT)
    : [];
  const rest = unstarred.filter((project) => !used.includes(project));
  const sections: ProjectSection<T>[] = [
    { id: 'starred', owner: null, projects: starred },
    { id: 'used', owner: null, projects: used },
    ...groupProjectsByOwner(rest).map((group) => ({ id: 'owner' as const, ...group })),
  ];
  return sections.filter((section) => section.projects.length > 0);
}
