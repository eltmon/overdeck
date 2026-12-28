import { describe, expect, it } from 'vitest';
import { PROJECT_FILTER_CONDITIONS, type ProjectCiSnapshot, type ProjectFilter, type ProjectFreshness } from '@overdeck/contracts';

import type { ProjectData } from '../../components/CommandDeck/projectsData';
import {
  countCondition, filterProjects, filterSearch, isMainFailing, isNewSince, isSameFilter, NO_FILTER, readFilter, sortProjects, type ProjectState,
} from '../projectFilter';

const QUIET: ProjectState = { needsMe: 0, working: 0, mainFailing: false, isNew: false, starred: false, asleep: false, tags: [], lastUsedAt: 0 };
const KNOWN: Record<string, Partial<ProjectState>> = {
  asks: { needsMe: 2, tags: ['payments'] },
  red: { mainFailing: true, tags: ['Payments', 'web'] },
  busy: { working: 1 },
  fresh: { isNew: true, lastUsedAt: 9 },
  liked: { starred: true, lastUsedAt: 5 },
  sleeper: { asleep: true },
  plain: {},
};
const owners: Record<string, string> = { asks: 'acme', red: 'other' };
const projects = Object.keys(KNOWN).map((key): ProjectData => ({ key, name: `The ${key}`, path: `/p/${key}`, githubRepo: `${owners[key] ?? 'me'}/${key}`, features: [] }));
const states = new Map(Object.entries(KNOWN).map(([key, state]) => [key, { ...QUIET, ...state }]));
const keys = (filter: Partial<ProjectFilter>) => filterProjects(projects, states, { ...NO_FILTER, ...filter }).map(({ project }) => project.key);

describe('the filters of the page Projects (PAN-7684)', () => {
  it.each([['needs-me', 'asks'], ['working', 'busy'], ['main-failing', 'red'], ['new', 'fresh'], ['starred', 'liked'], ['asleep', 'sleeper']] as const)('%s', (condition, key) => {
    expect(keys({ condition })).toEqual([key]);
    expect(countCondition(states, condition)).toBe(1);
  });

  it('shows every project without a filter', () => {
    expect(keys({})).toEqual(Object.keys(KNOWN));
  });

  it('a tag finds projects of two owners, in any spelling, and two tags want both', () => {
    expect(keys({ tags: ['payments'] })).toEqual(['asks', 'red']);
    expect(keys({ tags: ['PAYMENTS', 'web'] })).toEqual(['red']);
    expect(keys({ tags: ['payments'], condition: 'needs-me' })).toEqual(['asks']);
    expect(keys({ tags: ['gone'] })).toEqual([]);
  });

  it('text finds names, tags and links among what the other filters left', () => {
    expect(keys({ text: 'https://github.com/me/busy' })).toEqual(['busy']);
    expect(keys({ text: 'payments' }).sort()).toEqual(['asks', 'red']);
    expect(keys({ text: 'payments', condition: 'main-failing' })).toEqual(['red']);
    expect(keys({ text: '  ' })).toHaveLength(projects.length);
  });

  it('puts what needs the person first, then a failing main, work, the last use and the name', () => {
    expect(sortProjects([...projects].reverse().map((project) => ({ project })), states).map(({ project }) => project.key))
      .toEqual(['asks', 'red', 'busy', 'fresh', 'liked', 'plain', 'sleeper']);
  });

  it('comes back from the address as it was', () => {
    for (const condition of [null, ...PROJECT_FILTER_CONDITIONS]) {
      const filter = { condition, tags: ['a & b', 'payments'], text: 'x=1&y' };
      expect(readFilter(filterSearch(filter))).toEqual(filter);
    }
    expect(filterSearch(NO_FILTER)).toBe('');
    expect(filterSearch({ condition: 'needs-me', tags: ['payments'], text: '' })).toBe('?show=needs-me&tag=payments');
    expect(readFilter('?show=toString&tag=')).toEqual(NO_FILTER);
    expect(isSameFilter({ ...NO_FILTER, tags: ['b', 'A'] }, { ...NO_FILTER, tags: ['a', 'B'] })).toBe(true);
  });
});

describe('what the page knows of a project (PAN-7684)', () => {
  const ci = (conclusion: string) => ({ headSha: 'a', suites: { 1: { status: 'completed', conclusion } } }) as unknown as ProjectCiSnapshot;
  const main = (changedAt: number | null) => ({ facts: { main: { at: 9, failure: null, branch: 'main', changedAt } } }) as ProjectFreshness;

  it('main fails only by a failed run', () => {
    expect([ci('failure'), ci('success'), { headSha: 'a', suites: {} } as unknown as ProjectCiSnapshot, undefined].map(isMainFailing)).toEqual([true, false, false, false]);
  });

  it('new is a commit after the last visit, so nothing is new in a project that was never visited', () => {
    expect([isNewSince(main(7), 6), isNewSince(main(6), 6), isNewSince(main(7), 0), isNewSince(main(null), 6), isNewSince(undefined, 6)]).toEqual([true, false, false, false, false]);
  });
});
