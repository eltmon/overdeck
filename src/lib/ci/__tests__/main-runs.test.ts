/** PAN-7513: one read of the newest push runs of main serves everybody who asks within seconds, and never with something older than an event. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { callSite } from '../../call-site.js';
import { mainRunsMoved, MAIN_RUNS_SHARED_MS, newestPushRuns, resetMainRunsForTests, resolveCiHead } from '../main-runs.js';

let listed: string[];
const ghApi = vi.fn(async (_path: string): Promise<unknown> => ({ workflow_runs: listed.map((head_sha, id) => ({ id, head_sha, status: 'completed', conclusion: 'success', html_url: '', updated_at: '' })) }));
const ask = async (options: object = {}) => (await newestPushRuns('Acme/Web', 'main', ghApi, { shared: true, ...options })).map((run) => run.head_sha);
const suite = (status: string, conclusion: string | null = null, id = '1') => ({ id, status, conclusion });

beforeEach(() => {
  vi.useFakeTimers();
  resetMainRunsForTests();
  ghApi.mockClear();
  listed = ['a'];
});
afterEach(() => { vi.useRealTimers(); });

describe('newestPushRuns (PAN-7513)', () => {
  it('sends one request for all who ask within seconds, also at once', async () => {
    expect(await Promise.all([ask(), ask(), ask()])).toEqual([['a'], ['a'], ['a']]);
    vi.advanceTimersByTime(MAIN_RUNS_SHARED_MS - 1);
    expect(await newestPushRuns('acme/web', 'main', ghApi, { shared: true })).toHaveLength(1);
    expect(ghApi).toHaveBeenCalledTimes(1);
    expect(ghApi.mock.calls[0]![0]).toBe('repos/Acme/Web/actions/workflows/ci.yml/runs?branch=main&event=push&per_page=30');
  });

  it('reads again after 30 seconds, and for another repository', async () => {
    await ask();
    vi.advanceTimersByTime(MAIN_RUNS_SHARED_MS);
    await ask();
    await newestPushRuns('acme/other', 'main', ghApi, { shared: true });
    expect(ghApi).toHaveBeenCalledTimes(3);
  });

  it('reads again after an event of the branch, also when a read was on its way', async () => {
    const early = ask();
    mainRunsMoved('acme/web', 'main', 'a', suite('completed', 'success'));
    await early;
    await ask();
    await ask();
    expect(ghApi).toHaveBeenCalledTimes(2);
  });

  it('counts an event once: each job reports the suite again, and two handlers see it', async () => {
    mainRunsMoved('acme/web', 'main', 'a', suite('in_progress'));
    await ask();
    mainRunsMoved('Acme/Web', 'main', 'a', suite('in_progress'));
    await ask();
    expect(ghApi).toHaveBeenCalledTimes(1);
    mainRunsMoved('acme/web', 'main', 'a', suite('completed', 'failure'));
    await ask();
    // The failed jobs run again.
    mainRunsMoved('acme/web', 'main', 'a', suite('in_progress'));
    await ask();
    expect(ghApi).toHaveBeenCalledTimes(3);
  });

  describe('what a read listed is no news (PAN-7530)', () => {
    let status: string;
    beforeEach(() => {
      status = 'in_progress';
      ghApi.mockImplementation(async () => {
        const now = status;
        await Promise.resolve();
        return { workflow_runs: [{ id: 5, check_suite_id: 1, head_sha: 'a', status: now, conclusion: now === 'completed' ? 'success' : null, html_url: '', updated_at: '' }] };
      });
    });
    afterEach(() => { ghApi.mockImplementation(async () => ({ workflow_runs: listed.map((head_sha, id) => ({ id, head_sha, status: 'completed', conclusion: 'success', html_url: '', updated_at: '' })) })); });

    it('the first event of a suite that says the same keeps the answer, and one that says it ended does not', async () => {
      await ask();
      mainRunsMoved('acme/web', 'main', 'a', suite('in_progress'));
      await ask();
      expect(ghApi).toHaveBeenCalledTimes(1);
      mainRunsMoved('acme/web', 'main', 'a', suite('completed', 'success'));
      await ask();
      expect(ghApi).toHaveBeenCalledTimes(2);
    });

    it('a read that an event overtook does not put the older state back', async () => {
      const early = ask();
      mainRunsMoved('acme/web', 'main', 'a', suite('completed', 'success'));
      await early;
      status = 'completed';
      await ask();
      mainRunsMoved('acme/web', 'main', 'a', suite('completed', 'success'));
      await ask();
      expect(ghApi).toHaveBeenCalledTimes(2);
    });

    it('the read names who asked', async () => {
      let asker: string | undefined;
      ghApi.mockImplementation(async () => {
        await Promise.resolve();
        asker = callSite();
        return { workflow_runs: [] };
      });
      async function someMerge(): Promise<void> {
        await ask({ live: true });
      }
      await someMerge();
      expect(asker).toContain('newestPushRuns');
      expect(asker).toContain('someMerge');
    });
  });

  it('shares no list that lacks the run of the commit of the event', async () => {
    mainRunsMoved('acme/web', 'main', 'b');
    expect(await ask()).toEqual(['a']);
    listed = ['b', 'a'];
    expect(await ask()).toEqual(['b', 'a']);
    await ask();
    expect(ghApi).toHaveBeenCalledTimes(2);
  });

  it('reads for one who asks live, and the others may take that', async () => {
    const early = ask();
    await ask({ live: true });
    await early;
    await ask();
    expect(ghApi).toHaveBeenCalledTimes(2);
  });

  it('shares no failure: the one who read gets the error, and one who waited for it reads', async () => {
    ghApi.mockRejectedValueOnce(new Error('HTTP 502'));
    const [first, second] = await Promise.allSettled([ask(), ask()]);
    expect(first).toMatchObject({ status: 'rejected', reason: new Error('HTTP 502') });
    expect(second).toEqual({ status: 'fulfilled', value: ['a'] });
    await ask();
    expect(ghApi).toHaveBeenCalledTimes(3);
  });

  it('leaves a caller with a reader of its own alone', async () => {
    await newestPushRuns('acme/web', 'main', ghApi);
    await newestPushRuns('acme/web', 'main', ghApi);
    expect(ghApi).toHaveBeenCalledTimes(2);
    expect(await resolveCiHead('acme/web', 'main', ghApi)).toBe('a');
  });
});
