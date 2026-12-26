/**
 * PAN-7164: one project whose read never answers. `GET /api/workspace-registry`
 * and `GET /api/session-trees` answer in time, with the other projects' data
 * and that project's last good data marked stale.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DerivedIssueState, ProjectSessionTree } from '@overdeck/contracts';

const loadStates = vi.hoisted(() => vi.fn<(projectPath: string, issueIds: readonly string[]) => Promise<Map<string, DerivedIssueState>>>());
vi.mock('../../services/derived-issue-state.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  loadIssueStatesForProject: loadStates,
}));
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveProjectFromIssueSync: (issueId: string) => ({ projectPath: issueId.startsWith('MIN') ? '/myn' : '/overdeck' }),
}));

const storedPrs = vi.hoisted(() => vi.fn<(projectPath: string) => Promise<Map<string, { title: string }>>>());
vi.mock('../../../../lib/overdeck/stored-merged-prs.js', () => ({ readStoredMergedPrs: storedPrs }));

import { PROJECT_LOAD_LIMIT_MS, ROUTE_WAIT_MS } from '../../services/last-good-read.js';
import { readProjectTree } from '../projects.js';
import { issueRowStoredTitles, pipelineBadges } from '../workspace-registry.js';

const never = <T>() => new Promise<T>(() => {});
const states = (issueIds: readonly string[], state: string) =>
  new Map(issueIds.map((issueId) => [issueId, { issueId, state } as DerivedIssueState]));
const tree = (projectKey: string, issueId: string): ProjectSessionTree => ({ projectKey, features: [{ issueId, title: issueId, sessions: [] }] });

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-24T01:00:00Z'));
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe('workspace badges', () => {
  it('keep the last badge of a project that hangs, mark it, and give up its read in the end', async () => {
    const rows = [{ issueId: 'MIN-1' }, { issueId: 'PAN-1' }];
    loadStates.mockImplementation(async (_path, ids) => states(ids, 'working'));
    expect((await pipelineBadges(rows)).staleIssues.size).toBe(0);

    loadStates.mockImplementation((path, ids) => (path === '/myn' ? never() : Promise.resolve(states(ids, 'in-review'))));
    const pending = pipelineBadges(rows);
    await vi.advanceTimersByTimeAsync(ROUTE_WAIT_MS);
    const answer = await pending;
    expect(Object.fromEntries(answer.badges)).toEqual({ 'MIN-1': { state: 'working' }, 'PAN-1': { state: 'in-review' } });
    expect([...answer.staleIssues]).toEqual(['MIN-1']);

    // The next polls answer at once and start no second read of the hung project.
    const reads = () => loadStates.mock.calls.filter(([path]) => path === '/myn').length;
    const before = reads();
    const next = pipelineBadges(rows);
    await vi.advanceTimersByTimeAsync(0);
    expect([...(await next).staleIssues]).toEqual(['MIN-1']);
    expect(reads()).toBe(before);

    await vi.advanceTimersByTimeAsync(PROJECT_LOAD_LIMIT_MS);
    expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/workspace badges for \/myn failed/));
    loadStates.mockImplementation(async (_path, ids) => states(ids, 'merged'));
    const recovered = await pipelineBadges(rows);
    expect(recovered.staleIssues.size).toBe(0);
    expect(recovered.badges.get('MIN-1')).toEqual({ state: 'merged' });
  });
});

describe('stored titles', () => {
  it('of the other projects do not wait for a project that hangs', async () => {
    storedPrs.mockImplementation((path) => (path === '/myn' ? never() : Promise.resolve(new Map([['PAN-9', { title: 'Done' }]]))));
    const rows = [{ kind: 'issue', issueId: 'MIN-9', title: null }, { kind: 'issue', issueId: 'PAN-9', title: null }];
    const titles = issueRowStoredTitles(rows as unknown as Parameters<typeof issueRowStoredTitles>[0]);
    await vi.advanceTimersByTimeAsync(ROUTE_WAIT_MS);
    expect(Object.fromEntries(await titles)).toEqual({ 'PAN-9': 'Done' });
  });
});

describe('session trees', () => {
  const context = async () => ({}) as never;

  it('give the last good tree of a project that hangs, and a late answer replaces it', async () => {
    await expect(readProjectTree('myn-a', context, async () => tree('myn-a', 'MIN-1'))).resolves.toEqual(tree('myn-a', 'MIN-1'));

    let answer!: (value: ProjectSessionTree) => void;
    const hung = readProjectTree('myn-a', context, () => new Promise((resolve) => { answer = resolve; }));
    const other = readProjectTree('overdeck-a', context, async () => tree('overdeck-a', 'PAN-1'));
    await expect(other).resolves.toEqual(tree('overdeck-a', 'PAN-1'));
    await vi.advanceTimersByTimeAsync(ROUTE_WAIT_MS);
    await expect(hung).resolves.toEqual({ ...tree('myn-a', 'MIN-1'), stale: { since: '2026-12-24T01:00:00.000Z' } });

    answer(tree('myn-a', 'MIN-2'));
    await vi.advanceTimersByTimeAsync(0);
    const next = readProjectTree('myn-a', context, never);
    await vi.advanceTimersByTimeAsync(ROUTE_WAIT_MS);
    await expect(next).resolves.toMatchObject({ features: [{ issueId: 'MIN-2' }], stale: { since: '2026-12-24T01:00:04.000Z' } });
  });

  it('answer empty and marked when there is no good tree yet, also when the shared session list hangs', async () => {
    const hung = readProjectTree('myn-b', never, async () => tree('myn-b', 'MIN-1'));
    await vi.advanceTimersByTimeAsync(ROUTE_WAIT_MS);
    await expect(hung).resolves.toEqual({ projectKey: 'myn-b', features: [], stale: { since: null } });
  });
});
