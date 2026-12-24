/**
 * PAN-7251: a number GitHub named closed is not asked about again while a complete list of open issues lacks it.
 * A list that was cut off proves nothing, and nothing that deletes reads any of this.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const github = vi.hoisted(() => ({ states: new Map<number, 'open' | 'closed'>() }));
vi.mock('../../../src/lib/github-app-installations.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), appCoversRepo: async () => true,
}));
vi.mock('../../../src/lib/github-app.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getIssueState: async (_owner: string, _repo: string, number: number) => ({ state: github.states.get(number) ?? 'open' }),
}));
vi.mock('../../../src/lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolveGitHubIssue: (id: string) => ({ isGitHub: true, owner: 'o', repo: 'r', number: Number(id.split('-')[1]) }),
  resolveTrackerType: () => 'github',
}));
// GitHub holds the ticket (PAN-7304).
vi.mock('../../../src/lib/tracker/github-issue-write.js', async (importOriginal) => ({
  ...(await importOriginal<object>()), githubIssueWrite: async () => ({ may: true }),
}));

import { clearIssueClosedCache, isTrackerIssueClosed, readLiveTrackerIssueState } from '../../../src/lib/cloister/issue-closed.js';
import { setKnownClosedStore } from '../../../src/lib/known-closed-issues.js';
import { enableIssueStateCache, invalidateCachedIssueState, listIssueStatesCached } from '../../../src/lib/pipeline-membership-gather.js';

type State = { number: number; state: 'open' | 'closed' };
const rows = new Map<string, unknown>();
const store = {
  getStale: (_tracker: string, key: string) => rows.has(key) ? { data: rows.get(key) } : null,
  set: vi.fn((_tracker: string, key: string, data: unknown) => { rows.set(key, JSON.parse(JSON.stringify(data))); }),
};
const ask = vi.fn(async (_owner: string, _repo: string, numbers: number[]): Promise<State[]> =>
  numbers.map((number) => ({ number, state: github.states.get(number) ?? 'open' })));
/** What a gather lists as open, and what GitHub counts. */
const open = (numbers: number[], count: number | Error = numbers.length) => ({
  numbers, count: vi.fn(async () => { if (count instanceof Error) throw count; return count; }),
});
let disable: () => void;
/** A new process: nothing in memory, the store kept. */
const restart = () => { disable?.(); disable = enableIssueStateCache(); setKnownClosedStore(store); ask.mockClear(); };
const read = async (numbers: number[], listing?: ReturnType<typeof open>) =>
  Object.fromEntries((await listIssueStatesCached('O', 'r', numbers, ask, undefined, listing)).map(({ number, state }) => [number, state]));

beforeEach(async () => {
  rows.clear();
  store.set.mockClear();
  github.states = new Map([[1, 'open'], [2, 'open'], [5, 'closed'], [6, 'closed']]);
  restart();
  await read([5, 6], open([1, 2]));
  expect(ask).toHaveBeenCalledTimes(1);
  expect(store.set).toHaveBeenCalledTimes(1); // One write for all answers.
  restart();
});
afterEach(() => { disable(); setKnownClosedStore(null); clearIssueClosedCache(); });

describe('known closed issues', () => {
  it('asks only about new numbers after a restart, and counts once per half hour', async () => {
    github.states.set(7, 'closed');
    const listing = open([1, 2]);
    expect(await read([5, 6, 7], listing)).toEqual({ 5: 'closed', 6: 'closed', 7: 'closed' });
    expect(ask.mock.calls.map((call) => call[2])).toEqual([[7]]);
    await read([5, 6, 7], listing);
    expect(ask).toHaveBeenCalledTimes(1);
    expect(listing.count).toHaveBeenCalledTimes(1);
  });

  it.each([
    ['was cut off', open([1, 2], 3)],
    ['has a number twice, as after a shift of the pages', open([1, 2, 2], 3)],
    ['cannot be counted', open([1, 2], new Error('rate limit'))],
    ['is not given', undefined],
  ])('asks about every number, and finds the reopened one open, when the list %s', async (_name, listing) => {
    github.states.set(5, 'open'); // Reopened, and missing from the list.
    expect(await read([5, 6], listing)).toEqual({ 5: 'open', 6: 'closed' });
    expect(ask.mock.calls.map((call) => call[2])).toEqual([[5, 6]]);
    restart();
    github.states.set(5, 'closed');
    await read([5], open([1, 2]));
    expect(ask.mock.calls.map((call) => call[2])).toEqual([[5]]); // Open since then, so no longer remembered.
  });

  it('never takes an open issue for closed only because a list lacks it, even when the count fits', async () => {
    // #2 fell between two pages while #9 closed: two listed, two counted.
    expect(await read([2, 5], open([1, 9], 2))).toEqual({ 2: 'open', 5: 'closed' });
    expect(ask.mock.calls.map((call) => call[2])).toEqual([[2]]);
  });

  it('asks again after the tracker reported a change, also when it comes during the count', async () => {
    invalidateCachedIssueState('o', 'R', 5);
    await read([5, 6], open([1, 2]));
    expect(ask.mock.calls.map((call) => call[2])).toEqual([[5]]);

    restart();
    github.states.set(6, 'open');
    const listing = { numbers: [1, 2], count: async () => { invalidateCachedIssueState('o', 'r', 6); return 2; } };
    expect(await read([6], listing as ReturnType<typeof open>)).toEqual({ 6: 'open' });
  });

  it('works with a broken or locked store', async () => {
    rows.set('o/r', { not: 'a list' });
    restart();
    expect(await read([5], open([1, 2]))).toEqual({ 5: 'closed' });
    expect(ask).toHaveBeenCalledTimes(1);
    setKnownClosedStore({ getStale: () => { throw new Error('locked'); }, set: () => { throw new Error('locked'); } });
    invalidateCachedIssueState('o', 'r', 5);
    expect(await read([5], open([1, 2]))).toEqual({ 5: 'closed' });
  });

  it('is not what a deletion goes by: the reaper, the clean-up and close-out get the answer of GitHub', async () => {
    github.states.set(5, 'open'); // Reopened: remembered as closed, and a cut-off list lacks it.
    expect(rows.get('o/r')).toEqual([5, 6]);
    expect(await isTrackerIssueClosed('PAN-5')).toBe(false);
    expect(await readLiveTrackerIssueState('PAN-5')).toBe('open');
    // It is GitHub's answer, not a missing one that reads as "not closed".
    expect(await isTrackerIssueClosed('PAN-6')).toBe(true);
    expect(await readLiveTrackerIssueState('PAN-6')).toBe('closed');
  });
});
