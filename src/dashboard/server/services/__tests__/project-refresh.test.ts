import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../project-resource-refresh-queue.js', () => ({ enqueueProjectResourceRefresh: vi.fn() }));
vi.mock('../issue-service-singleton.js', () => ({ getSharedIssueService: vi.fn() }));
vi.mock('../github-state-service.js', () => ({ gitHubReaderStatus: () => null, gitHubRepositoriesWaitedOn: () => [] }));

import { isDeliberate } from '../../../../lib/network/network-call.js';
import type { ProjectConfig } from '../../../../lib/projects.js';
import { PROJECT_REFRESH_LIMIT_MS, refreshProject, type ProjectRefreshDeps } from '../project-refresh.js';

const NOW = Date.parse('2026-12-28T12:00:00Z');
const DAY = 24 * 60 * 60_000;

/** When each repository was confirmed, and what a refresh does. */
let confirmed: Record<string, number | undefined>;
let answer: (repository: string) => Promise<void>;
let trackerAt: number;
/** When the own part of a repository with more than 1000 open pull requests was confirmed (PAN-7902). */
let ownAt: Record<string, number | undefined>;
const refresh = vi.fn((options: { repository: string }) => answer(options.repository));
const scanDetails = vi.fn();
const readCold = vi.fn(async (_repositories: readonly string[]) => undefined);
const invalidateTracker = vi.fn(async () => { trackerAt = Date.now(); });

function press(key = 'a', config: Partial<ProjectConfig> = { github_repo: 'o/a' }, repositories = ['o/a', 'o/b'], over: Partial<ProjectRefreshDeps> = {}) {
  const known = (repository: string) => (confirmed[repository] === undefined ? null : { value: {}, confirmedAt: confirmed[repository]!, restored: false });
  const own = (repository: string) => (ownAt[repository] === undefined ? null : { value: [], branches: [], confirmedAt: ownAt[repository]!, restored: false });
  return refreshProject(key, {
    listProjects: async () => [{ key: 'a', config: { name: 'A', path: '/a', ...config } as ProjectConfig }],
    projectRepositories: async () => new Map([['a', repositories]]),
    localState: () => ({ defaultBranch: known, openPullRequests: (repository: string) => (own(repository) ? null : known(repository)), ownPullRequests: own, refresh }) as never,
    issues: () => ({ readCold, invalidateTracker, issuesChecked: () => ({ at: trackerAt, failure: null }) }),
    scanDetails,
    freshness: async () => ({ asOf: Date.now(), projects: [{ key: 'a', repositories, gap: null, plan: null, facts: { pullRequests: { at: confirmed['o/a'] ?? null, failure: null } } }] }),
    ...over,
  });
}

beforeEach(() => {
  vi.useFakeTimers({ now: NOW });
  vi.clearAllMocks();
  confirmed = { 'o/a': NOW - DAY, 'o/b': NOW - DAY };
  answer = async (repository) => { confirmed[repository] = Date.now(); };
  trackerAt = NOW - DAY;
  ownAt = {};
});
afterEach(() => { vi.useRealTimers(); });

describe('refreshProject (PAN-7680)', () => {
  it('asks GitHub about both repositories as a person, scans the details, and gives the new times', async () => {
    const asPerson: boolean[] = [];
    answer = async (repository) => { asPerson.push(isDeliberate()); confirmed[repository] = Date.now(); };
    expect(await press()).toMatchObject({ refreshed: true, project: { facts: { pullRequests: { at: NOW } } } });
    expect(refresh.mock.calls).toEqual([[{ repository: 'o/a', changed: true }], [{ repository: 'o/b', changed: true }]]);
    expect(asPerson).toEqual([true, true]);
    expect(scanDetails).toHaveBeenCalledWith(expect.objectContaining({ path: '/a' }), 'operator-refresh');
    expect(invalidateTracker).not.toHaveBeenCalled();
  });

  it('has the tickets that were never read read as a person, and nothing for a project on another tracker (PAN-7682)', async () => {
    const asPerson: boolean[] = [];
    readCold.mockImplementation(async () => { asPerson.push(isDeliberate()); });
    await press();
    expect(readCold.mock.calls).toEqual([[['o/a', 'o/b']]]);
    expect(asPerson).toEqual([true]);
    await press('a', { tracker: 'linear', issue_prefix: 'MIN' }, ['o/a']);
    expect(readCold).toHaveBeenCalledTimes(1);
  });

  it('is not refreshed when the promises resolve but no time moved, as while offline', async () => {
    answer = async () => undefined;
    expect(await press()).toMatchObject({ refreshed: false, project: { facts: { pullRequests: { at: NOW - DAY } } } });
  });

  it('is not refreshed when only one of two repositories answered', async () => {
    answer = async (repository) => { if (repository === 'o/a') confirmed[repository] = Date.now(); };
    expect((await press())?.refreshed).toBe(false);
  });

  it.each([['both have a newer time', true, true, true], ['only main was checked', true, false, false], ['only the own part was checked', false, true, false]])(
    'of a repository with an own part says refreshed only when both have a newer time: %s (PAN-7902)', async (_when, main, own, refreshed) => {
      ownAt = { 'o/a': NOW - DAY };
      answer = async (repository) => {
        if (main) confirmed[repository] = Date.now();
        if (own) ownAt[repository] = Date.now();
      };
      expect((await press('a', { github_repo: 'o/a' }, ['o/a']))?.refreshed).toBe(refreshed);
    });

  it('counts a first answer', async () => {
    confirmed = {};
    expect((await press())?.refreshed).toBe(true);
  });

  it('two presses are one, and a later one asks again', async () => {
    let finish = (): void => undefined;
    answer = (repository) => new Promise((resolve) => { const last = finish; finish = () => { last(); confirmed[repository] = Date.now(); resolve(); }; });
    const [first, second] = [press(), press()];
    await vi.advanceTimersByTimeAsync(10);
    finish();
    expect(await second).toBe(await first);
    expect(refresh).toHaveBeenCalledTimes(2);
    answer = async () => undefined;
    await press();
    expect(refresh).toHaveBeenCalledTimes(4);
  });

  it('answers after 45 seconds when nothing comes', async () => {
    answer = () => new Promise(() => undefined);
    const done = vi.fn();
    void press().then(done);
    await vi.advanceTimersByTimeAsync(PROJECT_REFRESH_LIMIT_MS - 1);
    expect(done).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(done).toHaveBeenCalledWith(expect.objectContaining({ refreshed: false }));
  });

  it('polls Linear for a project on Linear, and judges one without a repository by it', async () => {
    expect((await press('a', { tracker: 'linear', issue_prefix: 'MIN' }, []))?.refreshed).toBe(true);
    expect(invalidateTracker).toHaveBeenCalledWith('linear', { operator: true });
    expect(refresh).not.toHaveBeenCalled();
    invalidateTracker.mockRejectedValueOnce(new Error('no answer'));
    expect((await press('a', { tracker: 'linear', issue_prefix: 'MIN' }, []))?.refreshed).toBe(false);
  });

  it('knows no project by another key, and asks nothing for it', async () => {
    expect(await press('other')).toBeNull();
    expect(refresh).not.toHaveBeenCalled();
    expect(scanDetails).not.toHaveBeenCalled();
  });
});
