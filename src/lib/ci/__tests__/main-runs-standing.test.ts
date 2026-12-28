/** PAN-7576: for a look, the last list of the runs of main stands until something shows a change. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { setGitHubLocalState, type GitHubLocalState } from '../../github-state/local-state.js';
import { doubtMainRuns, MAIN_RUNS_SHARED_MS, MAIN_RUNS_STANDING_MS, mainRunsChanged, mainRunsMoved, newestPushRuns, resetMainRunsForTests, RUN_LISTED_MS, UNFINISHED_RUNS_STANDING_MS } from '../main-runs.js';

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

  describe('with a reader that asks for changes only', () => {
    const unchanged = new Error('304');
    const conditional = () => newestPushRuns('acme/web', 'main', ghApi, { shared: true, isUnchanged: (error) => error === unchanged });

    it('is confirmed by the answer "unchanged"', async () => {
      await conditional();
      mainRunsMoved('acme/web', 'main', 'a', { id: '2', status: 'queued', conclusion: null });
      vi.advanceTimersByTime(14 * MINUTE);
      ghApi.mockRejectedValueOnce(unchanged);
      await expect(conditional()).rejects.toThrow('304');
      vi.advanceTimersByTime(14 * MINUTE);
      expect(await looks()).toBe(false);
    });

    it('is not confirmed by another failure, or for a reader that has no list of its own', async () => {
      await read();
      vi.advanceTimersByTime(MAIN_RUNS_STANDING_MS);
      ghApi.mockRejectedValueOnce(unchanged);
      await expect(conditional()).rejects.toThrow('304');
      expect(await looks()).toBe(true);
      vi.advanceTimersByTime(MINUTE); // Else it would share the answer of the look.
      await conditional();
      vi.advanceTimersByTime(MAIN_RUNS_STANDING_MS);
      ghApi.mockRejectedValueOnce(new Error('502'));
      await expect(conditional()).rejects.toThrow('502');
      expect(await looks()).toBe(true);
    });

    it('an "unchanged" from before an event says nothing about what came after it', async () => {
      await conditional();
      vi.advanceTimersByTime(MINUTE);
      let answer: (error: Error) => void = () => undefined;
      ghApi.mockImplementationOnce(() => new Promise((_resolve, reject) => { answer = reject; }));
      const early = conditional().catch(() => undefined);
      await Promise.resolve();
      mainRunsMoved('acme/web', 'main', 'a', { id: '1', status: 'completed', conclusion: 'failure' });
      ghApi.mockRejectedValueOnce(new Error('502'));
      await read().catch(() => undefined);
      answer(unchanged);
      await early;
      expect(await looks()).toBe(true);
    });
  });

  it('an "unchanged" confirms what the reader read by itself after the shared read of another failed (PAN-7615)', async () => {
    const unchanged = new Error('304');
    const conditional = () => newestPushRuns('acme/web', 'main', ghApi, { shared: true, isUnchanged: (error) => error === unchanged });
    await conditional(); // Passed.
    vi.advanceTimersByTime(MINUTE);
    let fail: () => void = () => undefined;
    ghApi.mockImplementationOnce(() => new Promise((_resolve, reject) => { fail = () => reject(new Error('502')); }));
    const other = read().catch(() => undefined);
    ghApi.mockResolvedValueOnce({ workflow_runs: [{ id: 2, check_suite_id: 2, head_sha: 'a', status: 'completed', conclusion: 'failure', html_url: '', updated_at: '' }] });
    const shared = conditional();
    fail();
    await other;
    expect((await shared)[0]?.conclusion).toBe('failure');
    vi.advanceTimersByTime(14 * MINUTE);
    ghApi.mockRejectedValueOnce(unchanged);
    await expect(conditional()).rejects.toThrow('304');
    vi.advanceTimersByTime(MINUTE);
    const before = ghApi.mock.calls.length;
    const [run] = await newestPushRuns('acme/web', 'main', ghApi, { shared: true, standingMs: MAIN_RUNS_STANDING_MS });
    expect([run?.conclusion, ghApi.mock.calls.length - before]).toEqual(['failure', 0]);
  });

  it('stands without the commit that the event named once 2 minutes are over: that push started no CI (PAN-7614)', async () => {
    mainRunsMoved('acme/web', 'main', 'plan-only');
    vi.advanceTimersByTime(RUN_LISTED_MS - 1);
    expect([await looks(), await looks()]).toEqual([true, true]);
    vi.advanceTimersByTime(MAIN_RUNS_SHARED_MS);
    expect([await looks(), await looks()]).toEqual([true, false]);
  });

  it('is not kept when its read began before the network came back, and the next one is (PAN-7614)', async () => {
    let answer = (): void => undefined;
    ghApi.mockImplementationOnce(() => new Promise((resolve) => { answer = () => resolve({ workflow_runs: [] }); }));
    const before = read();
    doubtMainRuns();
    answer();
    await before;
    vi.advanceTimersByTime(MAIN_RUNS_SHARED_MS);
    expect([await looks(), await looks()]).toEqual([true, false]);
  });

  it('does not stand when it lacks the commit that the event named', async () => {
    mainRunsMoved('acme/web', 'main', 'b');
    await read();
    vi.advanceTimersByTime(MINUTE);
    expect(await looks()).toBe(true);
  });
});
