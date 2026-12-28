/** PAN-7679 WI-2: which projects the visible pages name. The caller passes the time, so no timer runs. */
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetOpenProjectsForTests, listOpenProjects, noteOpenProjects, onProjectOpened, OPEN_PROJECT_TTL_MS } from '../open-projects.js';

const T = 1_800_000_000_000;
const note = (page: string, seq: number, projects: string[], atMs: number) => noteOpenProjects({ page, seq, projects }, atMs);
const keys = (atMs: number) => listOpenProjects(atMs).map((project) => project.key);

beforeEach(() => _resetOpenProjectsForTests());

describe('open projects', () => {
  it('joins the projects of two pages, and forgets a page that names nothing', () => {
    note('tab-1', 1, ['b', 'a'], T);
    note('tab-2', 1, ['c', 'a'], T + 10);
    expect(listOpenProjects(T + 20)).toEqual([{ key: 'a', sinceMs: T }, { key: 'b', sinceMs: T }, { key: 'c', sinceMs: T + 10 }]);
    note('tab-2', 2, [], T + 30);
    expect(keys(T + 30)).toEqual(['a', 'b']);
  });

  it('keeps the first time while any page names the project, and starts again after a gap', () => {
    note('tab-1', 1, ['a'], T);
    note('tab-2', 1, ['a'], T + 5_000);
    note('tab-1', 2, [], T + 10_000);
    expect(listOpenProjects(T + 10_000)).toEqual([{ key: 'a', sinceMs: T }]);
    note('tab-2', 2, [], T + 20_000);
    note('tab-1', 3, ['a'], T + 30_000);
    expect(listOpenProjects(T + 30_000)).toEqual([{ key: 'a', sinceMs: T + 30_000 }]);
  });

  it('ignores a note that arrives after a later one, also after the page named nothing', () => {
    expect(note('tab-1', 2, [], T)).toBe(true);
    expect(note('tab-1', 1, ['a'], T + 1)).toBe(false);
    expect(note('tab-1', 2, ['a'], T + 1)).toBe(false);
    expect(keys(T + 1)).toEqual([]);
    expect(note('tab-1', 3, ['a'], T + 2)).toBe(true);
    expect(keys(T + 2)).toEqual(['a']);
  });

  it('drops a silent page after 90 seconds; a renewal keeps it', () => {
    note('tab-1', 1, ['a'], T);
    note('tab-2', 1, ['b'], T);
    note('tab-2', 2, ['b'], T + 40_000);
    expect(keys(T + OPEN_PROJECT_TTL_MS - 1)).toEqual(['a', 'b']);
    expect(keys(T + OPEN_PROJECT_TTL_MS)).toEqual(['b']);
    // Silent for longer than the limit, then back: open since it came back.
    note('tab-1', 2, ['a'], T + 100_000);
    expect(listOpenProjects(T + 100_000)[0]).toEqual({ key: 'a', sinceMs: T + 100_000 });
  });

  it('holds 200 pages; one more replaces the most silent', () => {
    for (let i = 0; i < 200; i += 1) note(`tab-${i}`, 1, [`p${i}`], T + i);
    note('tab-0', 2, ['p0'], T + 300);
    note('tab-new', 1, ['new'], T + 301);
    const open = keys(T + 301);
    expect(open).toHaveLength(200);
    expect(open).toContain('p0');
    expect(open).toContain('new');
    expect(open).not.toContain('p1');
  });
});

describe('onProjectOpened (PAN-7681)', () => {
  it('tells of each project that no page named before, and whether a person used it', () => {
    const opened = vi.fn();
    onProjectOpened((key, used) => { opened(key, used, keys(T)); });
    noteOpenProjects({ page: 'tab-1', seq: 1, projects: ['a', 'b', 'a'], used: ['b'] }, T);
    expect(opened.mock.calls).toEqual([['a', false, ['a', 'b']], ['b', true, ['a', 'b']]]);
  });

  it('does not tell of a renewal, a second page, a late note or a use of an open project', () => {
    note('tab-1', 1, ['a'], T);
    const opened = vi.fn();
    onProjectOpened(opened);
    note('tab-1', 3, ['a'], T + 40_000);
    note('tab-2', 1, ['a'], T + 41_000);
    note('tab-1', 2, ['b'], T + 42_000);
    noteOpenProjects({ page: 'tab-1', seq: 4, projects: ['a'], used: ['a'] }, T + 43_000);
    expect(opened).not.toHaveBeenCalled();
  });

  it('tells again after the project was closed or its page fell silent, and not after the end', () => {
    const opened = vi.fn();
    const stop = onProjectOpened(opened);
    note('tab-1', 1, ['a'], T);
    note('tab-1', 2, [], T + 1);
    note('tab-1', 3, ['a'], T + 2);
    note('tab-1', 4, ['a'], T + 2 + OPEN_PROJECT_TTL_MS);
    expect(opened).toHaveBeenCalledTimes(3);
    stop();
    note('tab-2', 1, ['b'], T + 3 + OPEN_PROJECT_TTL_MS);
    expect(opened).toHaveBeenCalledTimes(3);
  });
});
