import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import { gitHubLocalState, gitHubLocalStateForDisplay } from '../local-state.js';
import { REMOTE_MAX_AGE_MS, REMOTE_POLL_MS, startRemoteGitHubLocalState } from '../remote-local-state.js';

const view = (issues: string, restored = false) => ({ open: { value: [], confirmedAt: 1, restored }, finished: null, issuesChangedAt: { value: issues, confirmedAt: 1, restored }, defaultBranch: null });
let answer: () => Promise<Response>;
const asked: string[] = [];
let stop: () => void;
const start = () => {
  stop = startRemoteGitHubLocalState({
    dashboardUrl: 'http://127.0.0.1:1', token: 't',
    fetch: (async (url: string) => { asked.push(decodeURIComponent(url.split('?')[1] ?? '')); return answer(); }) as unknown as typeof fetch,
  });
};
const serve = (version: string, repositories: object) => async () => Response.json({ mode: 'serve', version, status: {}, repositories });

beforeEach(() => {
  vi.useFakeTimers();
  asked.length = 0;
});
afterEach(() => {
  stop();
  vi.useRealTimers();
  expect(gitHubLocalState()).toBeNull();
});

it('knows nothing, but is there, until the dashboard answers', async () => {
  answer = async () => { throw new Error('ECONNREFUSED'); };
  start();
  await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
  expect(gitHubLocalState()).not.toBeNull();
  expect(gitHubLocalState()!.openPullRequests('o/r')).toBeNull();
});

it('copies the answers, says which changed, and forgets them when the dashboard stops answering', async () => {
  answer = serve('1', { 'o/r': view('a'), 'o/other': view('a') });
  start();
  await vi.advanceTimersByTimeAsync(0);
  const heard = vi.fn();
  gitHubLocalState()!.onChange(heard);
  expect(gitHubLocalState()!.openPullRequests('O/R')?.value).toEqual([]);
  answer = serve('2', { 'o/r': view('b'), 'o/other': view('a') });
  await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
  expect(heard.mock.calls).toEqual([[['o/r']]]);
  answer = async () => Response.json({ mode: 'serve', unchanged: true });
  await vi.advanceTimersByTimeAsync(10 * REMOTE_POLL_MS);
  expect(asked.at(-1)).toBe('since=2');
  expect(gitHubLocalState()!.issuesChangedAt('o/r')?.value).toBe('b');
  answer = async () => Response.json({ error: 'reader-unavailable' }, { status: 503 });
  await vi.advanceTimersByTimeAsync(REMOTE_MAX_AGE_MS + REMOTE_POLL_MS);
  expect(gitHubLocalState()!.issuesChangedAt('o/r')).toBeNull();
});

it('keeps saved answers out of gitHubLocalState()', async () => {
  answer = serve('1', { 'o/r': view('a', true) });
  start();
  await vi.advanceTimersByTimeAsync(0);
  expect(gitHubLocalState()!.issuesChangedAt('o/r')).toBeNull();
  expect(gitHubLocalStateForDisplay()!.issuesChangedAt('o/r')?.value).toBe('a');
});

it('passes on holds and refreshes', async () => {
  answer = serve('1', {});
  start();
  await vi.advanceTimersByTimeAsync(0);
  const releases = [gitHubLocalState()!.hold('O/R'), gitHubLocalState()!.hold('o/r')];
  await gitHubLocalState()!.refresh({ repository: 'o/r' });
  expect(asked.slice(1)).toEqual(['since=1&hold=o/r', 'since=1&hold=o/r&refresh=o/r']);
  releases.forEach((release) => release());
  await gitHubLocalState()!.refresh();
  expect(asked.at(-1)).toBe('since=1&refresh=1');
});

it('has no provider while the dashboard\'s reader is off', async () => {
  answer = async () => Response.json({ mode: 'off' });
  start();
  await vi.advanceTimersByTimeAsync(0);
  expect(gitHubLocalState()).toBeNull();
  answer = serve('1', { 'o/r': view('a') });
  await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
  expect(gitHubLocalState()!.issuesChangedAt('o/r')?.value).toBe('a');
});
