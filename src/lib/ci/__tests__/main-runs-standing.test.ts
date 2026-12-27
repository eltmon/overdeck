/** PAN-7576: for a look, the last list of the runs of main stands until something shows a change. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setGitHubLocalState, type GitHubLocalState } from '../../github-state/local-state.js';
import { doubtMainRuns, MAIN_RUNS_STANDING_MS, mainRunsChanged, mainRunsMoved, mainRunsUnchanged, newestPushRuns, resetMainRunsForTests, UNFINISHED_RUNS_STANDING_MS } from '../main-runs.js';

const MINUTE = 60_000;
let status: string;
let branch: { sha: string; checks: string } | null;
let withdraw: () => void;
const ghApi = vi.fn(async (_path: string): Promise<unknown> => ({ workflow_runs: [{ id: 1, check_suite_id: 1, head_sha: 'a', status, conclusion: status === 'completed' ? 'success' : null, html_url: '', updated_at: '' }] }));
const read = () => newestPushRuns('acme/web', 'main', ghApi, { shared: true });
/** Whether a look needs a request. */
async function looks(options: object = {}): Promise<boolean> {
  const before = ghApi.mock.calls.length;
  await newestPushRuns('Acme/Web', 'main', ghApi, { shared: true, standingMs: MAIN_RUNS_STANDING_MS, ...options });
  return ghApi.mock.calls.length > before;
}

beforeEach(() => {
  vi.useFakeTimers();
  resetMainRunsForTests();
  [status, branch] = ['completed', { sha: 'a', checks: 'success' }];
  withdraw = setGitHubLocalState({ defaultBranch: () => branch && { value: branch, confirmedAt: 0, restored: false } } as unknown as GitHubLocalState);
});
afterEach(() => { withdraw(); vi.useRealTimers(); });

describe('the last list of the runs of main', () => {
  it('stands for a look for 15 minutes, and for 5 while a run is unfinished', async () => {
    await read();
    vi.advanceTimersByTime(MAIN_RUNS_STANDING_MS - 1);
    expect(await looks()).toBe(false);
    vi.advanceTimersByTime(1);
    status = 'in_progress';
    expect(await looks()).toBe(true);
    vi.advanceTimersByTime(UNFINISHED_RUNS_STANDING_MS - 1);
    expect(await looks()).toBe(false);
    vi.advanceTimersByTime(1);
    expect(await looks()).toBe(true);
  });

  it('does not stand for a merge, for others who ask, or for a look that wants a newer one', async () => {
    await read();
    vi.advanceTimersByTime(3 * MINUTE);
    expect(await looks({ standingMs: 2 * MINUTE })).toBe(true);
    expect(await looks({ live: true })).toBe(true);
    vi.advanceTimersByTime(MINUTE);
    expect(await looks({ standingMs: undefined })).toBe(true);
  });

  it.each([
    ['an event', () => mainRunsMoved('acme/web', 'main', 'b')],
    ['another commit in the pulse', () => { branch = { sha: 'b', checks: 'success' }; }],
    ['other checks in the pulse', () => { branch = { sha: 'a', checks: 'failure' }; }],
    ['a branch that is not known now', () => { branch = null; }],
    ['a run that Overdeck started again', () => mainRunsChanged('acme/web', 'main')],
    ['a time without network', () => doubtMainRuns()],
  ])('does not stand after %s', async (_what, change) => {
    await read();
    vi.advanceTimersByTime(MINUTE);
    change();
    expect(await looks()).toBe(true);
  });

  it('does not stand when the change came while it was on its way', async () => {
    const reading = read();
    mainRunsMoved('acme/web', 'main', 'b');
    await reading;
    vi.advanceTimersByTime(MINUTE);
    expect(await looks()).toBe(true);
  });

  it('is confirmed by an answer "unchanged"', async () => {
    await read();
    mainRunsMoved('acme/web', 'main', 'b');
    vi.advanceTimersByTime(14 * MINUTE);
    ghApi.mockRejectedValueOnce(new Error('304'));
    await expect(read()).rejects.toThrow('304');
    expect(mainRunsUnchanged('Acme/Web', 'main')).toBeUndefined();
    vi.advanceTimersByTime(14 * MINUTE);
    expect(await looks()).toBe(false);
  });
});
