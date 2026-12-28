import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const ask = vi.hoisted(() => vi.fn());
vi.mock('../../github-quota/graphql-partial.js', () => ({ githubGraphqlPartial: ask }));

import { keepContextInFakeTimers } from '../../../../tests/helpers/timers-with-context.js';
import { setGitHubLocalState, type GitHubLocalState, type LocalPullRequest } from '../../github-state/local-state.js';
import { resetSecondTriesForTests } from '../../github-quota/second-try.js';
import { asAsked, isDeliberate, NetworkPausedError } from '../../network/network-call.js';
import {
  heldBackThreadCounts, keepThreadCounts, listUnresolvedThreadCounts, noteReviewThreadEvent, resetUnresolvedThreadsForTests,
  UNRESOLVED_THREADS_MAX_AGE_MS, UNRESOLVED_THREADS_TTL_MS,
} from '../unresolved-threads.js';

const repository = (...prs: Array<[number, boolean[]]>) => ({
  pullRequests: { nodes: prs.map(([number, resolved]) => ({ number, reviewThreads: { nodes: resolved.map((isResolved) => ({ isResolved })) } })) },
});
const answer = (...repositories: unknown[]) => ({ data: Object.fromEntries(repositories.map((value, index) => [`r${index}`, value])), errors: [] });
const lost = () => new NetworkPausedError('api.github.com', 'offline', Date.now());

/** Asks, and lets the short time pass in which the projects of a board gather. */
async function read(repo = 'o/a'): Promise<Array<[number, number]>> {
  const counts = listUnresolvedThreadCounts(repo);
  await vi.advanceTimersByTimeAsync(200);
  return [...await counts];
}

beforeEach(() => { vi.useFakeTimers(); keepContextInFakeTimers(); ask.mockReset(); resetUnresolvedThreadsForTests(); keepThreadCounts(null); });
afterEach(() => { keepThreadCounts(null); resetSecondTriesForTests(); vi.useRealTimers(); });

describe('listUnresolvedThreadCounts (PAN-4753 WI-7)', () => {
  it('counts unresolved threads per PR and omits PRs with none', async () => {
    ask.mockResolvedValue(answer(repository([10, [false, true, false]], [11, [true]], [12, []])));
    expect(await read()).toEqual([[10, 2]]);
  });

  it('is empty for a malformed slug, and asks nothing', async () => {
    expect((await listUnresolvedThreadCounts('nope')).size).toBe(0);
    expect(ask).not.toHaveBeenCalled();
  });

  it('is empty when the read fails, and tries again after 2 minutes, not at every look at the board', async () => {
    ask.mockRejectedValue(lost());
    for (let look = 0; look < 6; look += 1) expect(await read()).toEqual([]);
    expect(ask).toHaveBeenCalledTimes(1);
    ask.mockResolvedValue(answer(repository([10, [false]])));
    await vi.advanceTimersByTimeAsync(UNRESOLVED_THREADS_TTL_MS);
    await read();
    expect(await read()).toEqual([[10, 1]]);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('asks one question for all projects of a board, and one without an answer does not hide the others (PAN-7600)', async () => {
    ask.mockResolvedValue(answer(repository([1, [false]]), null, repository([3, [false, false]])));
    const counts = await Promise.all([read('o/a'), read('o/b'), read('o/c')]);
    expect(counts).toEqual([[[1, 1]], [], [[3, 2]]]);
    expect(ask).toHaveBeenCalledTimes(1);
  });
});

describe('with the local GitHub state (PAN-7600)', () => {
  let updatedAt: string;
  /** The other open pull requests, listed before number 1. */
  let others: number[];
  let withdraw: () => void;
  const saved = new Map<string, { mark: string; value: unknown; at: number }>();
  const store = {
    get: (key: string, mark: string) => { const entry = saved.get(key); return entry?.mark === mark ? entry : null; },
    set: (key: string, mark: string, value: unknown) => { saved.set(key, { mark, value: JSON.parse(JSON.stringify(value)), at: Date.now() }); },
  } as unknown as Parameters<typeof keepThreadCounts>[0];

  beforeEach(() => {
    saved.clear();
    updatedAt = '2026-12-25T00:00:00Z';
    others = [];
    keepThreadCounts(store);
    withdraw = setGitHubLocalState({
      openPullRequests: () => ({ value: [...others.map((number) => ({ key: { number }, updatedAt: '2026-12-24T00:00:00Z' })), { key: { number: 1 }, updatedAt }] as unknown as LocalPullRequest[], confirmedAt: 0, restored: false }),
      refresh: async () => undefined,
    } as unknown as GitHubLocalState);
  });
  afterEach(() => withdraw());

  it('a restart gives the last counts at once and asks nothing while no pull request changed', async () => {
    ask.mockResolvedValue(answer(repository([1, [false, false]])));
    expect(await read()).toEqual([[1, 2]]);
    resetUnresolvedThreadsForTests();
    expect([...await listUnresolvedThreadCounts('o/a')]).toEqual([[1, 2]]);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('the open pull requests in another order are the same ones', async () => {
    others = [3, 2];
    ask.mockResolvedValue(answer(repository([1, [false]], [2, [false, false]])));
    await read();
    resetUnresolvedThreadsForTests();
    others = [2, 3];
    ask.mockRejectedValue(lost());
    await vi.advanceTimersByTimeAsync(UNRESOLVED_THREADS_TTL_MS);
    expect(await read()).toEqual([[1, 1], [2, 2]]);
    expect(ask).toHaveBeenCalledTimes(1);
  });

  it('after a restart with a changed pull request the last counts are shown at once, also when GitHub does not answer', async () => {
    ask.mockResolvedValue(answer(repository([1, [false, false]])));
    await read();
    resetUnresolvedThreadsForTests();
    updatedAt = '2026-12-25T01:00:00Z';
    await vi.advanceTimersByTimeAsync(UNRESOLVED_THREADS_TTL_MS);
    ask.mockRejectedValue(lost());
    expect([...await listUnresolvedThreadCounts('o/a')]).toEqual([[1, 2]]);
    expect(await read()).toEqual([[1, 2]]);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it.each(['after the read', 'during the read', 'right after the restart'])('a thread event %s is not forgotten by a restart', async (when) => {
    ask.mockImplementation(async () => { if (when === 'during the read') noteReviewThreadEvent('o/a'); return answer(repository([1, [false, false]])); });
    await read();
    if (when === 'after the read') noteReviewThreadEvent('o/a');
    resetUnresolvedThreadsForTests();
    if (when === 'right after the restart') noteReviewThreadEvent('o/a');
    await vi.advanceTimersByTimeAsync(UNRESOLVED_THREADS_TTL_MS);
    ask.mockReset().mockResolvedValue(answer(repository([1, [false]])));
    await read();
    expect(await read()).toEqual([[1, 1]]);
  });

  it('a pull request that changed during the restart is read, and so is everything after half an hour', async () => {
    ask.mockResolvedValue(answer(repository([1, [false, false]])));
    await read();
    resetUnresolvedThreadsForTests();
    updatedAt = '2026-12-25T01:00:00Z';
    await vi.advanceTimersByTimeAsync(UNRESOLVED_THREADS_TTL_MS);
    ask.mockResolvedValue(answer(repository([1, [false]])));
    await read();
    expect(await read()).toEqual([[1, 1]]);
    expect(ask).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(UNRESOLVED_THREADS_MAX_AGE_MS);
    ask.mockResolvedValue(answer(repository([1, [true]])));
    expect(await read()).toEqual([[1, 1]]); // The board does not wait.
    expect(await read()).toEqual([]);
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it('a repository without an answer keeps its counts, and the others get their new ones', async () => {
    ask.mockResolvedValue(answer(repository([1, [false]]), repository([1, [false]])));
    await Promise.all([read('o/a'), read('o/b')]);
    updatedAt = '2026-12-25T01:00:00Z';
    await vi.advanceTimersByTimeAsync(UNRESOLVED_THREADS_TTL_MS);
    ask.mockResolvedValue(answer(null, repository([1, [false, false]])));
    await Promise.all([read('o/a'), read('o/b')]);
    expect(await Promise.all([read('o/a'), read('o/b')])).toEqual([[[1, 1]], [[1, 2]]]);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it('a lost answer keeps the counts, saves nothing, and is not taken for a fresh one', async () => {
    ask.mockResolvedValue(answer(repository([1, [false]])));
    await read();
    ask.mockRejectedValue(lost());
    noteReviewThreadEvent('O/A');
    const before = JSON.stringify([...saved]);
    await vi.advanceTimersByTimeAsync(UNRESOLVED_THREADS_TTL_MS);
    for (let look = 0; look < 4; look += 1) expect(await read()).toEqual([[1, 1]]);
    expect(ask).toHaveBeenCalledTimes(2);
    expect(JSON.stringify([...saved])).toBe(before);
    ask.mockResolvedValue(answer(repository([1, [true]])));
    await vi.advanceTimersByTimeAsync(UNRESOLVED_THREADS_TTL_MS);
    await read();
    expect(await read()).toEqual([]);
  });
});

describe('refused by the limit for looks (PAN-7668)', () => {
  const refused = () => new NetworkPausedError('api.github.com', 'budget', Date.now() + 30_000);

  it('asks once more at the named time, for all refused repos together, and shows the last counts until then', async () => {
    ask.mockResolvedValue(answer(repository([1, [false]]), repository([2, [false]])));
    await Promise.all([read('o/a'), read('o/b')]);
    await vi.advanceTimersByTimeAsync(UNRESOLVED_THREADS_TTL_MS);
    ask.mockRejectedValueOnce(refused()).mockResolvedValue(answer(repository([1, [false, false]]), repository([2, []])));
    await Promise.all([read('o/a'), read('o/b')]);
    for (let look = 0; look < 5; look += 1) expect(await read('o/a')).toEqual([[1, 1]]);
    expect(ask).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(36_000);
    expect(ask).toHaveBeenCalledTimes(3);
    expect([await read('o/a'), await read('o/b')]).toEqual([[[1, 2]], []]);
    expect(ask).toHaveBeenCalledTimes(3);
  });

  it('says from when the shown counts are while it is held back, and nothing before and after (PAN-7499)', async () => {
    ask.mockResolvedValue(answer(repository([1, [false]])));
    const countedAt = Date.now() + 100;
    await read();
    expect(heldBackThreadCounts('o/a')).toBeNull();
    await vi.advanceTimersByTimeAsync(UNRESOLVED_THREADS_TTL_MS);
    ask.mockRejectedValueOnce(refused());
    await read();
    expect(heldBackThreadCounts('O/A')).toEqual({ countedAt, againAt: expect.any(Number) });
    await vi.advanceTimersByTimeAsync(36_000);
    expect(heldBackThreadCounts('o/a')).toBeNull();
    resetUnresolvedThreadsForTests();
    ask.mockRejectedValueOnce(refused());
    await read();
    expect(heldBackThreadCounts('o/a')).toMatchObject({ countedAt: null });
  });

  it('says no age for a number that was never read, also after a failure and a refusal', async () => {
    ask.mockRejectedValueOnce(lost());
    await read();
    await vi.advanceTimersByTimeAsync(UNRESOLVED_THREADS_TTL_MS);
    ask.mockRejectedValueOnce(refused());
    await read();
    expect(heldBackThreadCounts('o/a')).toMatchObject({ countedAt: null });
  });

  it('says that the number is old also after a second refusal, with the time of the next question', async () => {
    ask.mockResolvedValueOnce(answer(repository([1, [false]])));
    const countedAt = Date.now() + 100;
    await read();
    await vi.advanceTimersByTimeAsync(UNRESOLVED_THREADS_TTL_MS);
    ask.mockImplementation(async () => { throw refused(); });
    await read();
    await vi.advanceTimersByTimeAsync(46_000);
    const { againAt, ...held } = heldBackThreadCounts('o/a')!;
    expect(held).toEqual({ countedAt });
    const times = ask.mock.calls.length;
    await vi.advanceTimersByTimeAsync(againAt - Date.now() - 300);
    await read();
    expect(ask.mock.calls.length).toBe(times);
    await vi.advanceTimersByTimeAsync(100);
    await read();
    expect(ask.mock.calls.length).toBe(times + 1);
  });

  it('refused twice it waits for its next turn', async () => {
    ask.mockImplementation(async () => { throw refused(); });
    await read();
    await vi.advanceTimersByTimeAsync(36_000);
    expect(ask).toHaveBeenCalledTimes(2);
    for (let look = 0; look < 5; look += 1) { await read(); await vi.advanceTimersByTimeAsync(20_000); }
    expect(ask).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(UNRESOLVED_THREADS_TTL_MS);
    expect(ask).toHaveBeenCalledTimes(2);
  });

  it.each(['while the look of a tab is under way', 'after it was refused'])('a person who opens the page %s gets fresh counts, with one question', async (when) => {
    ask.mockResolvedValue(answer(repository([1, [false]])));
    await read();
    await vi.advanceTimersByTimeAsync(UNRESOLVED_THREADS_TTL_MS);
    let asked = 0;
    ask.mockImplementation(async () => {
      if (!isDeliberate()) throw refused();
      asked += 1;
      return answer(repository([1, [false, false, false]]));
    });
    const tab = listUnresolvedThreadCounts('o/a');
    if (when === 'after it was refused') await vi.advanceTimersByTimeAsync(200);
    const people = [asAsked(() => listUnresolvedThreadCounts('o/a')), asAsked(() => listUnresolvedThreadCounts('o/a'))];
    await vi.advanceTimersByTimeAsync(400);
    expect((await Promise.all(people)).map((counts) => [...counts])).toEqual([[[1, 3]], [[1, 3]]]);
    expect([...await tab]).toEqual([[1, 1]]);
    expect(asked).toBe(1);
  });

  it('the question of a person does not leave with one that a tab gathers for another repo', async () => {
    ask.mockImplementation(async () => { if (!isDeliberate()) throw refused(); return answer(repository([1, [false]])); });
    const tab = listUnresolvedThreadCounts('o/b');
    const page = asAsked(() => listUnresolvedThreadCounts('o/a'));
    await vi.advanceTimersByTimeAsync(200);
    expect([[...await page], [...await tab]]).toEqual([[[1, 1]], []]);
  });

  it('a page does not wait long for a GitHub that is silent', async () => {
    ask.mockResolvedValue(answer(repository([1, [false]])));
    await read();
    await vi.advanceTimersByTimeAsync(UNRESOLVED_THREADS_TTL_MS);
    ask.mockRejectedValueOnce(refused()).mockReturnValue(new Promise(() => undefined));
    await read();
    const page = asAsked(() => listUnresolvedThreadCounts('o/a'));
    await vi.advanceTimersByTimeAsync(2_000);
    expect([...await page]).toEqual([[1, 1]]);
  });
});
