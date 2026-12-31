/** PAN-7679, PAN-7684 WI-1: stars, last use, sleep, tags and saved filters of projects, against a real overdeck.db. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { closeOverdeckDatabase, getOverdeckDatabase } from '../../../../src/lib/overdeck/infra.js';
import {
  changeProjects, listProjectFilters, listProjectPersonal, listProjectTags, noteProjectsUsed, onProjectsStarred, projectTagOf, removeProjectFilter,
  saveProjectFilter, setProjectStar,
} from '../../../../src/lib/overdeck/project-personal.js';

const NOW = 1_800_000_000_000;
let home: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'pan-7679-store-'));
  vi.stubEnv('OVERDECK_HOME', home);
  closeOverdeckDatabase();
});
afterEach(() => {
  closeOverdeckDatabase();
  vi.unstubAllEnvs();
  rmSync(home, { recursive: true, force: true });
});

describe('project-personal', () => {
  it('keeps a star across a reopened database, and starring twice keeps the first time', () => {
    expect(listProjectPersonal()).toEqual([]);
    setProjectStar('demo', true, NOW);
    setProjectStar('demo', true, NOW + 5_000);
    closeOverdeckDatabase();
    expect(listProjectPersonal()).toEqual([{ key: 'demo', starredAtMs: NOW, lastUsedAtMs: null, asleepAtMs: null }]);
  });

  it('tells of new stars, one or many, and of no unstar (PAN-8099)', () => {
    const heard: string[][] = [];
    const stop = onProjectsStarred((keys) => heard.push([...keys]));
    setProjectStar('demo', true, NOW);
    setProjectStar('demo', true, NOW + 1);
    setProjectStar('demo', false, NOW + 2);
    changeProjects(['a', 'b'], { kind: 'star' }, NOW);
    changeProjects(['a', 'c'], { kind: 'star' }, NOW);
    changeProjects(['a'], { kind: 'star' }, NOW);
    changeProjects(['a'], { kind: 'unstar' }, NOW);
    changeProjects(['a'], { kind: 'sleep' }, NOW);
    expect(heard).toEqual([['demo'], ['a', 'b'], ['c']]);
    stop();
    setProjectStar('later', true, NOW);
    expect(heard).toHaveLength(3);
  });

  it('unstars without touching the last use, and unstarring an unknown project stores nothing', () => {
    noteProjectsUsed(['demo'], NOW);
    setProjectStar('demo', true, NOW);
    setProjectStar('demo', false, NOW + 1);
    setProjectStar('other', false, NOW + 1);
    expect(listProjectPersonal()).toEqual([{ key: 'demo', starredAtMs: null, lastUsedAtMs: NOW, asleepAtMs: null }]);
  });

  it('stamps the last use at most once a minute, for each project on its own', () => {
    setProjectStar('a', true, NOW);
    noteProjectsUsed(['a'], NOW);
    noteProjectsUsed(['a', 'b'], NOW + 59_999);
    expect(listProjectPersonal()).toEqual([
      { key: 'a', starredAtMs: NOW, lastUsedAtMs: NOW, asleepAtMs: null },
      { key: 'b', starredAtMs: null, lastUsedAtMs: NOW + 59_999, asleepAtMs: null },
    ]);
    noteProjectsUsed(['a'], NOW + 60_000);
    expect(listProjectPersonal()[0]).toEqual({ key: 'a', starredAtMs: NOW, lastUsedAtMs: NOW + 60_000, asleepAtMs: null });
    noteProjectsUsed([], NOW + 900_000);
    expect(listProjectPersonal()).toHaveLength(2);
  });
});

describe('several projects at once (PAN-7684)', () => {
  it('an old table gets the column and keeps its stars', () => {
    getOverdeckDatabase().exec('CREATE TABLE `project_personal` (`project_key` text PRIMARY KEY NOT NULL, `starred_at` integer, `last_used_at` integer)');
    getOverdeckDatabase().prepare('INSERT INTO project_personal VALUES (?, ?, ?)').run('demo', NOW, NOW + 1);
    expect(listProjectPersonal()).toEqual([{ key: 'demo', starredAtMs: NOW, lastUsedAtMs: NOW + 1, asleepAtMs: null }]);
    expect(changeProjects(['demo'], { kind: 'sleep' }, NOW + 2)).toEqual(['demo']);
    closeOverdeckDatabase();
    expect(listProjectPersonal()).toEqual([{ key: 'demo', starredAtMs: NOW, lastUsedAtMs: NOW + 1, asleepAtMs: NOW + 2 }]);
  });

  it('returns only the keys that changed, and a second sleep keeps the time of the first', () => {
    const keys = Array.from({ length: 12 }, (_, i) => `p${String(i).padStart(2, '0')}`);
    expect(changeProjects(keys.slice(0, 3), { kind: 'sleep' }, NOW)).toEqual(keys.slice(0, 3));
    expect(changeProjects([...keys, keys[11]!], { kind: 'sleep' }, NOW + 5)).toEqual(keys.slice(3));
    expect(listProjectPersonal().map((row) => row.asleepAtMs)).toEqual(keys.map((_, i) => (i < 3 ? NOW : NOW + 5)));
    expect(changeProjects(['p00', 'never-asleep'], { kind: 'wake' }, NOW + 6)).toEqual(['p00']);
    expect(changeProjects(['p00'], { kind: 'star' }, NOW + 7)).toEqual(['p00']);
    expect(changeProjects(['p00', 'p01'], { kind: 'star' }, NOW + 8)).toEqual(['p01']);
    expect(changeProjects(['p00', 'p02'], { kind: 'unstar' }, NOW + 9)).toEqual(['p00']);
  });

  it('a tag keeps its first spelling', () => {
    expect(changeProjects(['one/shop'], { kind: 'tag', tag: ' Payments ' }, NOW)).toEqual(['one/shop']);
    expect(changeProjects(['one/shop', 'two/bank'], { kind: 'tag', tag: 'payments' }, NOW)).toEqual(['two/bank']);
    changeProjects(['two/bank'], { kind: 'tag', tag: 'Alpha' }, NOW);
    expect(Object.fromEntries(listProjectTags())).toEqual({ 'one/shop': ['Payments'], 'two/bank': ['Alpha', 'Payments'] });
    expect(changeProjects(['one/shop', 'none'], { kind: 'untag', tag: 'PAYMENTS' }, NOW)).toEqual(['one/shop']);
    expect(Object.fromEntries(listProjectTags())).toEqual({ 'two/bank': ['Alpha', 'Payments'] });
  });

  it('a tag has 1 to 40 characters and no comma', () => {
    for (const wrong of ['', '   ', 'a,b', 'x'.repeat(41), 7, null]) expect(projectTagOf(wrong), String(wrong)).toBeNull();
    expect(projectTagOf(` ${'x'.repeat(40)} `)).toBe('x'.repeat(40));
    expect(() => changeProjects(['a'], { kind: 'tag', tag: 'a,b' }, NOW)).toThrow();
    expect(listProjectTags().size).toBe(0);
  });

  it('saves a filter, replaces one with the same name, and keeps at most 50', () => {
    const filter = { name: 'Shops', condition: 'needs-me' as const, tags: ['Payments'], text: 'x' };
    expect(saveProjectFilter(filter, NOW)).toBe(true);
    expect(saveProjectFilter({ ...filter, name: 'shops', condition: null }, NOW + 1)).toBe(true);
    const [saved, ...others] = listProjectFilters();
    expect(others).toEqual([]);
    expect(saved).toEqual({ id: expect.any(String), name: 'shops', condition: null, tags: ['Payments'], text: 'x' });
    for (let i = 1; i < 50; i += 1) expect(saveProjectFilter({ ...filter, name: `f${i}` }, NOW + 1 + i)).toBe(true);
    expect(saveProjectFilter({ ...filter, name: 'one more' }, NOW + 99)).toBe(false);
    expect(saveProjectFilter({ ...filter, name: 'f1' }, NOW + 99)).toBe(true);
    removeProjectFilter(saved!.id);
    expect(listProjectFilters()).toHaveLength(49);
    expect(saveProjectFilter({ ...filter, name: 'one more' }, NOW + 100)).toBe(true);
  });
});
