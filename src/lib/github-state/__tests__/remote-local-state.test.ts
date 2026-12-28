import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { FIRST_ANSWER_WAIT_MS, firstAnswer, resetFirstAnswerForTests } from '../../network/first-answer.js';
import { gitHubLocalState, gitHubLocalStateForDisplay, whenGitHubKnown } from '../local-state.js';
import { currentResting, isProjectResting } from '../../projects/resting.js';
import { currentDeferred, isRepositoryDeferred } from '../deferred.js';
import { REMOTE_MAX_AGE_MS, REMOTE_POLL_MS, REMOTE_WAITING_POLL_MS, startRemoteGitHubLocalState } from '../remote-local-state.js';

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
  resetFirstAnswerForTests();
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
  await gitHubLocalState()!.refresh({ repository: 'o/r', changed: true });
  expect(asked.at(-1)).toBe('since=1&refresh=o/r&changed=1');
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

describe('the first answer (PAN-7441)', () => {
  const HOST = 'api.github.com';
  /** What a patrol would do now. */
  const patrol = async () => {
    const pass = vi.fn();
    whenGitHubKnown(pass);
    await vi.advanceTimersByTimeAsync(0);
    return pass;
  };

  it('is asked for until the dashboard has one; then the copy is there and what waited goes on', async () => {
    answer = async () => Response.json({ mode: 'serve', version: '1', status: {}, repositories: { 'o/r': view('a', true) }, waiting: true });
    start();
    const early = await patrol();
    expect(gitHubLocalState()!.current()).toBe(false);
    answer = async () => Response.json({ mode: 'serve', unchanged: true, waiting: true });
    await vi.advanceTimersByTimeAsync(REMOTE_WAITING_POLL_MS);
    expect(asked).toEqual(['first=1', 'first=1&since=1']);
    expect(await patrol()).not.toHaveBeenCalled();
    expect(early).not.toHaveBeenCalled();

    answer = serve('2', { 'o/r': view('b') });
    await vi.advanceTimersByTimeAsync(REMOTE_WAITING_POLL_MS);
    expect(firstAnswer(HOST)).toBeNull();
    expect(gitHubLocalState()!.current()).toBe(true);
    expect(await patrol()).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(REMOTE_WAITING_POLL_MS);
    expect(asked).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    expect(asked.at(-1)).toBe('since=2');
  });

  it('a patrol that began before the answer runs after it was applied', async () => {
    let send: (response: Response) => void = () => undefined;
    answer = () => new Promise((resolve) => { send = resolve; });
    start();
    const seen = vi.fn();
    whenGitHubKnown(() => seen(gitHubLocalState()!.issuesChangedAt('o/r')?.value));
    await vi.advanceTimersByTimeAsync(3_000);
    expect(seen).not.toHaveBeenCalled();
    send(await serve('1', { 'o/r': view('a') })());
    await vi.advanceTimersByTimeAsync(0);
    expect(seen.mock.calls).toEqual([['a']]);
  });

  it('a dashboard that does not answer ends nothing, but nobody waits longer than 10 seconds', async () => {
    answer = async () => { throw new Error('ECONNREFUSED'); };
    start();
    const pass = vi.fn();
    whenGitHubKnown(pass);
    let waited = false;
    void firstAnswer(HOST)!.then(() => { waited = true; });
    await vi.advanceTimersByTimeAsync(FIRST_ANSWER_WAIT_MS - 1);
    expect(waited).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(waited).toBe(true);
    expect(await firstAnswer(HOST)).toMatchObject({ came: false });
    expect(pass).not.toHaveBeenCalled();
  });

  it('a patrol does not run on a copy older than 90 seconds, and runs at once with the reader off', async () => {
    answer = serve('1', { 'o/r': view('a') });
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(await patrol()).toHaveBeenCalledTimes(1);
    answer = async () => { throw new Error('ECONNREFUSED'); };
    await vi.advanceTimersByTimeAsync(REMOTE_MAX_AGE_MS + 1);
    expect(await patrol()).not.toHaveBeenCalled();
    answer = async () => Response.json({ mode: 'off' });
    await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
    const pass = vi.fn();
    whenGitHubKnown(pass);
    expect(pass).toHaveBeenCalledTimes(1);
  });

  it('a dashboard whose reader is off holds nobody', async () => {
    answer = async () => Response.json({ mode: 'off' });
    start();
    await vi.advanceTimersByTimeAsync(0);
    expect(firstAnswer(HOST)).toBeNull();
    expect(await patrol()).toHaveBeenCalledTimes(1);
  });
});

it('the Deacon rests what the dashboard says, and nothing after 90 s (PAN-7684)', async () => {
  const resting = { projects: ['a'], repositories: ['o/a'], linear: false };
  answer = async () => Response.json({ mode: 'serve', version: '1', status: {}, repositories: {}, resting });
  start();
  await vi.advanceTimersByTimeAsync(0);
  expect(currentResting()).toEqual(resting);
  answer = async () => Response.json({ mode: 'serve', unchanged: true, resting: { ...resting, projects: ['a', 'b'] } });
  await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
  expect(isProjectResting('b')).toBe(true);
  answer = async () => { throw new Error('ECONNREFUSED'); };
  await vi.advanceTimersByTimeAsync(REMOTE_MAX_AGE_MS - 1);
  expect(isProjectResting('a')).toBe(true);
  await vi.advanceTimersByTimeAsync(1);
  expect(isProjectResting('a')).toBe(false);
  // An older dashboard does not say it, and one whose reader is off does.
  answer = async () => Response.json({ mode: 'off', resting });
  await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
  expect(isProjectResting('a')).toBe(true);
  answer = async () => Response.json({ mode: 'off' });
  await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
  expect(isProjectResting('a')).toBe(false);
});

it('the Deacon waits for the same repositories as the dashboard, and for none after 90 s (PAN-7683)', async () => {
  answer = async () => Response.json({ mode: 'serve', version: '1', status: {}, repositories: {}, deferred: ['o/a'] });
  start();
  await vi.advanceTimersByTimeAsync(0);
  expect(isRepositoryDeferred('O/A')).toBe(true);
  answer = async () => Response.json({ mode: 'serve', unchanged: true, deferred: ['o/a', 'o/b'] });
  await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
  expect(currentDeferred()).toEqual(['o/a', 'o/b']);
  // An older dashboard does not say it.
  answer = async () => Response.json({ mode: 'serve', unchanged: true });
  await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
  expect(currentDeferred()).toEqual([]);
  answer = async () => Response.json({ mode: 'serve', unchanged: true, deferred: ['o/a'] });
  await vi.advanceTimersByTimeAsync(REMOTE_POLL_MS);
  answer = async () => { throw new Error('ECONNREFUSED'); };
  await vi.advanceTimersByTimeAsync(REMOTE_MAX_AGE_MS);
  expect(currentDeferred()).toEqual([]);
});
