/** PAN-7600: the tickets of the Flywheel statistics are kept over a restart, and only those that changed are asked for. */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ ask: vi.fn(), repo: vi.fn() }));
vi.mock('../../../../src/lib/github-quota/graphql-partial.js', () => ({ githubGraphqlPartial: mocks.ask }));
vi.mock('../../../../src/lib/overdeck/github-listing-repos.js', async (original) => ({
  ...(await original<typeof import('../../../../src/lib/overdeck/github-listing-repos.js')>()), gitHubRepoForListing: mocks.repo,
}));

import { asAsked, isDeliberate, NetworkPausedError } from '../../../../src/lib/network/network-call.js';
import {
  keepSubstrateIssues, listSubstrateIssues, resetSubstrateIssuesForTests, SUBSTRATE_ASK_MS, SUBSTRATE_READ_ALL_MS, SUBSTRATE_RETRY_MS,
} from '../../../../src/lib/flywheel/substrate-issues.js';

const START = Date.parse('2026-12-27T12:00:00Z');
const SINCE = new Date('2026-11-01T00:00:00Z');
const MINUTE = 60_000;
const issue = (number: number, over: object = {}) => ({ number, title: `t${number}`, createdAt: '2026-12-01T00:00:00Z', closedAt: null, labels: { nodes: [{ name: 'P1' }] }, ...over });
const page = (nodes: unknown[], endCursor: string | null = null) => ({ errors: [], data: { repository: { issues: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes } } } });
const variables = (call: number) => mocks.ask.mock.calls[call]![1] as { since: string | null; after: string | null };
const saved = new Map<string, unknown>();
const store = {
  get: (key: string) => (saved.has(key) ? { mark: '', value: JSON.parse(JSON.stringify(saved.get(key))), at: 0 } : null),
  set: (key: string, _mark: string, value: unknown) => { saved.set(key, value); },
} as unknown as Parameters<typeof keepSubstrateIssues>[0];
const read = async (since = SINCE) => {
  const found = await listSubstrateIssues('/p', since);
  await vi.advanceTimersByTimeAsync(1);
  return found.issues.map(({ number }) => number).sort();
};

const uptime = vi.spyOn(process, 'uptime');

beforeEach(() => {
  uptime.mockReturnValue(60 * 60);
  vi.useFakeTimers({ now: START });
  mocks.ask.mockReset(); mocks.repo.mockReset().mockResolvedValue('O/Repo');
  saved.clear(); resetSubstrateIssuesForTests(); keepSubstrateIssues(store);
});
afterEach(() => { keepSubstrateIssues(null); vi.useRealTimers(); });
afterAll(() => { uptime.mockRestore(); });

describe('a person opens the page while the look of a tab is refused (PAN-7668)', () => {
  let asked: number;
  beforeEach(() => {
    asked = 0;
    mocks.ask.mockImplementation(async () => {
      if (!isDeliberate()) throw new NetworkPausedError('api.github.com', 'budget', Date.now() + 30_000);
      asked += 1;
      return page([issue(1), issue(2)]);
    });
  });

  it('nothing is known yet: the page asks itself, once for two of them', async () => {
    const tab = listSubstrateIssues('/p', SINCE);
    const people = [asAsked(() => listSubstrateIssues('/p', SINCE)), asAsked(() => listSubstrateIssues('/p', SINCE))];
    await expect(tab).rejects.toThrow('not asked');
    expect((await Promise.all(people)).map(({ issues }) => issues.length)).toEqual([2, 2]);
    expect(asked).toBe(1);
  });

  it('something is known: a tab waits for its turn, and the page of a person brings the new ones', async () => {
    await asAsked(() => read());
    await vi.advanceTimersByTimeAsync(SUBSTRATE_ASK_MS);
    await read();
    const calls = mocks.ask.mock.calls.length;
    await read();
    expect(mocks.ask).toHaveBeenCalledTimes(calls);
    await asAsked(() => read());
    expect(asked).toBe(2);
    expect((await listSubstrateIssues('/p', SINCE)).asOf).toBeGreaterThan(START);
  });
});

describe('listSubstrateIssues', () => {
  it('asks nothing for an hour, also after a restart, and says how old the list is', async () => {
    mocks.ask.mockResolvedValue(page([issue(1)]));
    expect(await read()).toEqual([1]);
    resetSubstrateIssuesForTests();
    await vi.advanceTimersByTimeAsync(SUBSTRATE_ASK_MS - MINUTE);
    const found = await listSubstrateIssues('/p', SINCE);
    expect(found).toMatchObject({ issues: [{ number: 1, labels: ['P1'] }], asOf: START });
    expect(mocks.ask).toHaveBeenCalledTimes(1);
  });

  it('after an hour it shows the kept ones at once and asks one question for those that changed', async () => {
    mocks.ask.mockResolvedValue(page([issue(1), issue(2)]));
    await read();
    await vi.advanceTimersByTimeAsync(SUBSTRATE_ASK_MS);
    mocks.ask.mockResolvedValue(page([issue(2, { closedAt: '2026-12-27T12:30:00Z' }), issue(3)]));
    expect(await read()).toEqual([1, 2]);
    expect(await read()).toEqual([1, 2, 3]);
    expect(mocks.ask).toHaveBeenCalledTimes(2);
    expect(Date.parse(variables(1).since!)).toBeLessThan(START);
    expect((await listSubstrateIssues('/p', SINCE)).issues.find(({ number }) => number === 2)!.closedAt).toBe('2026-12-27T12:30:00Z');
  });

  it('in the first 10 minutes of a start the daily read waits, and one question for the changes goes out (PAN-7637)', async () => {
    mocks.ask.mockResolvedValue(page([issue(1), issue(2)]));
    await read();
    resetSubstrateIssuesForTests();
    await vi.advanceTimersByTimeAsync(SUBSTRATE_READ_ALL_MS);
    uptime.mockReturnValue(9 * 60);
    mocks.ask.mockResolvedValue(page([]));
    expect(await listSubstrateIssues('/p', SINCE)).toMatchObject({ asOf: START, issues: [{ number: 1 }, { number: 2 }] });
    for (let minute = 0; minute < 5; minute += 1, await vi.advanceTimersByTimeAsync(MINUTE)) expect(await read()).toEqual([1, 2]);
    expect(mocks.ask).toHaveBeenCalledTimes(2);
    expect(variables(1).since).not.toBeNull();

    uptime.mockReturnValue(10 * 60);
    mocks.ask.mockResolvedValue(page([issue(2)]));
    await read();
    expect(variables(2).since).toBeNull();
    expect(await read()).toEqual([2]);
    expect(mocks.ask).toHaveBeenCalledTimes(3);
  });

  it('once a day all are read, so that one without the label goes', async () => {
    mocks.ask.mockResolvedValue(page([issue(1), issue(2)]));
    await read();
    await vi.advanceTimersByTimeAsync(SUBSTRATE_READ_ALL_MS);
    mocks.ask.mockResolvedValue(page([issue(2)]));
    await read();
    expect(variables(1).since).toBeNull();
    expect(await read()).toEqual([2]);
  });

  it('a wider window reads as far back as it needs, and a narrower one asks nothing', async () => {
    mocks.ask.mockResolvedValue(page([issue(1)]));
    await read(new Date('2026-11-15T00:00:00Z'));
    mocks.ask.mockResolvedValueOnce(page([issue(1)], 'next')).mockResolvedValueOnce(page([issue(4, { createdAt: '2026-10-20T00:00:00Z' }), issue(5, { createdAt: '2026-09-01T00:00:00Z' })], 'more'));
    expect(await read(new Date('2026-10-01T00:00:00Z'))).toEqual([1, 4]);
    expect(variables(2).after).toBe('next');
    expect(mocks.ask).toHaveBeenCalledTimes(3);
    await read();
    expect(mocks.ask).toHaveBeenCalledTimes(3);
  });

  it('two pages opened together share one read, and a narrower one does not replace a wider one', async () => {
    let finish: Array<() => void> = [];
    mocks.ask.mockImplementation((_query: string) => new Promise((resolve) => { finish.push(() => resolve(page([issue(1, { createdAt: '2026-10-20T00:00:00Z' }), issue(2)]))); }));
    const narrow = listSubstrateIssues('/p', SINCE);
    const later = listSubstrateIssues('/p', new Date(SINCE.getTime() + 5));
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.ask).toHaveBeenCalledTimes(1);
    const wide = listSubstrateIssues('/p', new Date('2026-10-01T00:00:00Z'));
    await vi.advanceTimersByTimeAsync(1);
    expect(mocks.ask).toHaveBeenCalledTimes(2);
    for (const done of finish.reverse()) { done(); await vi.advanceTimersByTimeAsync(1); }
    await Promise.all([narrow, later, wide]);
    expect(await read(new Date('2026-10-01T00:00:00Z'))).toEqual([1, 2]);
    expect(mocks.ask).toHaveBeenCalledTimes(2);
  });

  it('without an answer the kept ones stay, keep their age, and the next try comes after 5 minutes', async () => {
    mocks.ask.mockResolvedValue(page([issue(1)]));
    await read();
    await vi.advanceTimersByTimeAsync(SUBSTRATE_ASK_MS);
    mocks.ask.mockRejectedValue(new TypeError('fetch failed'));
    for (let look = 0; look < 4; look += 1, await vi.advanceTimersByTimeAsync(MINUTE)) expect(await read()).toEqual([1]);
    expect(mocks.ask).toHaveBeenCalledTimes(2);
    expect((await listSubstrateIssues('/p', SINCE)).asOf).toBe(START);
    await vi.advanceTimersByTimeAsync(SUBSTRATE_RETRY_MS);
    await read();
    expect(mocks.ask).toHaveBeenCalledTimes(3);
  });

  it('with nothing known a failed read is an error, never an empty list', async () => {
    mocks.ask.mockRejectedValue(new Error('HTTP 502'));
    await expect(listSubstrateIssues('/p', SINCE)).rejects.toThrow('HTTP 502');
    mocks.ask.mockResolvedValue({ data: { repository: null }, errors: [{ message: 'NOT_FOUND' }] });
    await expect(listSubstrateIssues('/p', SINCE)).rejects.toThrow('NOT_FOUND');
    expect(saved.size).toBe(0);
  });
});
