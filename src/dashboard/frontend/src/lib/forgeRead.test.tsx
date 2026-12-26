/** PAN-7396: pages read the forge when opened and after a pushed change, and keep what they know when it does not answer. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, renderHook } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useDiscussionsQuery, useIssueCheckRunsQuery, usePrQuery } from '../components/CommandDeck/ZoneCOverviewTabs/queries';
import { useDeftReviewCycle } from '../components/deft/queries';
import { releaseWord } from '../components/Stage/HomePane/HomeMetaLine';
import { useReleaseStatus } from '../components/Stage/HomePane/useReleaseStatus';
import { FORGE_READ_SPACING_MS } from './forgeRead';
import { DEFAULT_QUERY_CLIENT_OPTIONS } from './queryClientOptions';
import { useDashboardStore } from './store';

const HOUR = 60 * 60_000;
let answer: () => Response;
/** An answer takes a moment, as it does from a server: readers that ask together share it. */
const served = async (_url: string): Promise<Response> => {
  await new Promise((resolve) => setTimeout(resolve, 5));
  return answer();
};
const fetchMock = vi.fn(served);

const known = { issueId: 'PAN-1', pr: { number: 7, state: 'OPEN' } };
const noAnswer = { issueId: 'PAN-1', pr: null, error: 'gh pr view failed: api.github.com is not reachable; not asked again yet' };

function pushPr(over: Record<string, unknown> = {}): void {
  const pr = { url: 'https://github.com/o/r/pull/7', number: 7, reviewState: 'none', checks: 'pending', mergeable: null, ...over };
  act(() => useDashboardStore.setState({ derivedIssueStateByIssueId: { 'PAN-1': { issueId: 'PAN-1', state: 'in-review', pr } } } as never));
}
function pushVersion(version: number): void {
  act(() => useDashboardStore.setState({ githubPrs: { 'github.com/O/r#7': { version } } } as never));
}
const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function read<T>(hook: () => T) {
  const client = new QueryClient({ defaultOptions: DEFAULT_QUERY_CLIENT_OPTIONS });
  return renderHook(hook, { wrapper: ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider> });
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('fetch', fetchMock);
  answer = () => Response.json(known);
  pushPr();
});
afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  fetchMock.mockClear();
  fetchMock.mockImplementation(served);
  useDashboardStore.setState({ derivedIssueStateByIssueId: {}, githubPrs: {} } as never);
});

describe('reads that the server answers by asking the forge', () => {
  it.each([
    ['usePrQuery', () => usePrQuery('PAN-1')],
    ['useIssueCheckRunsQuery', () => useIssueCheckRunsQuery('PAN-1')],
    ['useDiscussionsQuery', () => useDiscussionsQuery('PAN-1')],
  ])('%s reads once for a page that stays open, also when the forge does not answer', async (_name, hook) => {
    answer = () => Response.json(noAnswer);
    read(hook as () => unknown);
    await pass(HOUR);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('an unanswered read is an error with no data, not an absent pull request', async () => {
    answer = () => Response.json(noAnswer);
    const { result } = read(() => usePrQuery('PAN-1'));
    await pass(10);
    expect(result.current).toMatchObject({ isError: true, isSuccess: false, data: undefined, error: { message: noAnswer.error } });
  });

  it('keeps the last known answer when a later read is not answered', async () => {
    const { result } = read(() => usePrQuery('PAN-1'));
    await pass(10);
    answer = () => Response.json(noAnswer);
    pushPr({ checks: 'green' });
    await pass(FORGE_READ_SPACING_MS + 10);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(result.current.isError).toBe(true);
    expect(result.current.data?.pr?.number).toBe(7);
  });

  it('reads again after a pushed change, once for all readers, and at most once a minute while a CI run sends many', async () => {
    read(() => [usePrQuery('PAN-1'), usePrQuery('PAN-1')]);
    await pass(10);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    for (let version = 1; version <= 60; version += 1) {
      pushVersion(version);
      await pass(5_000);
    }
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(4);
    expect(fetchMock.mock.calls.length).toBeLessThanOrEqual(6);
    // The last change is not lost.
    await pass(FORGE_READ_SPACING_MS);
    const settled = fetchMock.mock.calls.length;
    await pass(HOUR);
    expect(fetchMock).toHaveBeenCalledTimes(settled);
  });

  it('reads the release status once a minute only while a release runs, and an unanswered read is not "no runs"', async () => {
    const release = (status: string) => ({ available: true, runs: [{ tag: 'v1', status, conclusion: null }] });
    answer = () => Response.json(release('in_progress'));
    const { result } = read(() => useReleaseStatus('overdeck'));
    await pass(3 * FORGE_READ_SPACING_MS);
    expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(3);
    answer = () => Response.json({ available: true, runs: [], error: 'api.github.com not asked: low-data mode is on' });
    await pass(2 * FORGE_READ_SPACING_MS);
    const calls = fetchMock.mock.calls.length;
    await pass(HOUR);
    expect(fetchMock).toHaveBeenCalledTimes(calls);
    expect(result.current.data?.runs[0]?.tag).toBe('v1');
  });

  it("does not take Deft's verdict over an unread pull request for an answer", async () => {
    const cycle = { verdict: 'NO_REVIEWER_INSTALLED', errors: ['check runs failed: api.github.com is not reachable; not asked again yet'] };
    fetchMock.mockImplementation(async (url) => Response.json(url === '/api/deft/issues' ? { issues: [{ issueId: 'PAN-1' }] } : cycle));
    const { result } = read(() => useDeftReviewCycle('PAN-1'));
    await pass(100);
    expect(result.current).toMatchObject({ isError: true, data: undefined, error: { message: cycle.errors[0] } });
  });

  it('shows the rest of a release status whose runs GitHub did not answer, when nothing better is known', async () => {
    answer = () => Response.json({ available: true, runs: [], npmPackages: [{ name: 'p' }], error: 'HTTP 404' });
    const { result } = read(() => useReleaseStatus('overdeck'));
    await pass(100);
    expect(result.current.data).toMatchObject({ npmPackages: [{ name: 'p' }], error: 'HTTP 404' });
    expect(releaseWord(result.current.data)?.text).toBe('Releases not known');
  });

  it('keeps the known messages when a source of the discussions does not answer', async () => {
    answer = () => Response.json({ issueId: 'PAN-1', prNumber: 7, items: [{ id: 'a' }, { id: 'b' }] });
    const { result } = read(() => useDiscussionsQuery('PAN-1'));
    await pass(100);
    answer = () => Response.json({ issueId: 'PAN-1', prNumber: null, items: [], errors: ['gh pr list failed'] });
    act(() => useDashboardStore.setState({ githubPrs: { 'github.com/o/r#7': { version: 1, observedAt: 'later' } } } as never));
    await pass(FORGE_READ_SPACING_MS + 100);
    expect(result.current.data).toMatchObject({ prNumber: 7, items: [{ id: 'a' }, { id: 'b' }], errors: ['gh pr list failed'] });
  });
});
