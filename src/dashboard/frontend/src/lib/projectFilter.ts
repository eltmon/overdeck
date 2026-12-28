/**
 * PAN-7684: the filters and the order of the page Projects. Pure: the page
 * gives it what it knows of each project, so a filter asks no server.
 */
import {
  deriveProjectCi, PROJECT_FILTER_CONDITIONS, type ProjectCiSnapshot, type ProjectFilter, type ProjectFilterCondition, type ProjectFreshness,
} from '@overdeck/contracts';

import type { ProjectData } from '../components/CommandDeck/projectsData';
import { searchProjects, type ProjectSearchResult } from './projectSearch';

/** What is known of one project. */
export interface ProjectState {
  /** How many things wait for the person. */
  needsMe: number;
  working: number;
  mainFailing: boolean;
  /** Its main branch has a commit from after the last visit. */
  isNew: boolean;
  starred: boolean;
  asleep: boolean;
  tags: readonly string[];
  /** Server time in ms; 0 for a project that was never used. */
  lastUsedAt: number;
}
export type ProjectStates = ReadonlyMap<string, ProjectState>;

export const NO_FILTER: ProjectFilter = { condition: null, tags: [], text: '' };

// PAN-7685 brings `useFailingMains` and `useProjectNews` in `projectNews.ts`. Once they are here, they replace these two.
export function isMainFailing(ci: ProjectCiSnapshot | undefined): boolean {
  return ci !== undefined && Object.keys(ci.suites).length > 0 && deriveProjectCi(ci).state === 'failure';
}
/** False for a project that was never visited: nothing can be new since then. */
export function isNewSince(freshness: ProjectFreshness | undefined, lastUsedAt: number): boolean {
  return lastUsedAt > 0 && (freshness?.facts.main?.changedAt ?? 0) > lastUsedAt;
}

const CONDITIONS: Record<ProjectFilterCondition, (state: ProjectState) => boolean> = {
  'needs-me': (state) => state.needsMe > 0,
  working: (state) => state.working > 0,
  'main-failing': (state) => state.mainFailing,
  new: (state) => state.isNew,
  starred: (state) => state.starred,
  asleep: (state) => state.asleep,
};

export function countCondition(states: ProjectStates, condition: ProjectFilterCondition): number {
  return [...states.values()].filter(CONDITIONS[condition]).length;
}

/** The projects with the condition, every tag and the text. `why` says what the text matched, when it is not the name. */
export function filterProjects(projects: readonly ProjectData[], states: ProjectStates, { condition, tags, text }: ProjectFilter): ProjectSearchResult[] {
  const wanted = tags.map((tag) => tag.toLowerCase());
  const left = projects.filter(({ key }) => {
    const state = states.get(key);
    if (!state) return false;
    const own = state.tags.map((tag) => tag.toLowerCase());
    return (condition === null || CONDITIONS[condition](state)) && wanted.every((tag) => own.includes(tag));
  });
  if (!text.trim()) return left.map((project) => ({ project }));
  return searchProjects(left, text, {
    stars: new Set(),
    lastUsed: {},
    tags: Object.fromEntries([...states].map(([key, state]) => [key, state.tags])),
  });
}

/** What needs the person first, then a failing main branch, then work, then the last use, then the name. */
export function sortProjects<T extends { project: ProjectData }>(rows: readonly T[], states: ProjectStates): T[] {
  const rank = ({ project }: T): number[] => {
    const state = states.get(project.key);
    return state ? [Number(state.needsMe > 0), Number(state.mainFailing), Number(state.working > 0), state.lastUsedAt] : [0, 0, 0, 0];
  };
  return rows
    .map((row) => ({ row, rank: rank(row) }))
    .sort((a, b) => {
      const at = a.rank.findIndex((value, i) => value !== b.rank[i]);
      return at < 0 ? a.row.project.name.localeCompare(b.row.project.name) : b.rank[at]! - a.rank[at]!;
    })
    .map(({ row }) => row);
}

export const isSameFilter = (a: ProjectFilter, b: ProjectFilter): boolean => filterSearch(a).toLowerCase() === filterSearch(b).toLowerCase();

/** The filter in the address: `?show=needs-me&tag=payments&q=shop`. */
export function readFilter(search: string): ProjectFilter {
  const params = new URLSearchParams(search);
  const condition = PROJECT_FILTER_CONDITIONS.find((known) => known === params.get('show')) ?? null;
  return { condition, tags: params.getAll('tag').filter(Boolean), text: params.get('q') ?? '' };
}

/** Empty without a filter, else with the leading `?`. */
export function filterSearch({ condition, tags, text }: ProjectFilter): string {
  const params = new URLSearchParams();
  if (condition) params.set('show', condition);
  for (const tag of [...tags].sort((a, b) => a.localeCompare(b))) params.append('tag', tag);
  if (text.trim()) params.set('q', text.trim());
  return params.size > 0 ? `?${params}` : '';
}
