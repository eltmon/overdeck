import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { runGh } = vi.hoisted(() => ({ runGh: vi.fn() }));
vi.mock('../../../../lib/github-quota/run-gh.js', () => ({ runGh }));

import type { PullRequestSnapshot } from '@overdeck/contracts';
import { FINISHED_CI } from '../../../../lib/ci/__tests__/check-rows.fixture.js';
import { asAsked, currentNetworkLane, isDeliberate, withNetworkLane } from '../../../../lib/network/network-call.js';
import { confirmChecks, CONFIRM_CONCURRENCY, CONFIRM_RETRY_MS, CONFIRM_SPACING_MS, createChecksConfirmer } from '../pr-checks-confirm.js';

const KEY = { host: 'github.com', repository: 'eltmon/overdeck', number: 42 };
const row = { headRefOid: 'sha-1', statusCheckRollup: [...FINISHED_CI] };
const snapshot = { state: 'open', checks: 'green', mergeable: true } as PullRequestSnapshot;
const runs = (status: string, conclusion: string | null) => ({ workflow_runs: [{ id: 1, path: '.github/workflows/ci.yml', status, conclusion }] });
/** One GitHub answer for the head's runs; the PR still has the head that is asked about. */
const github = (answer: () => Promise<unknown>) => {
  const readRuns = vi.fn(answer);
  let head = '';
  const ghApi = async (path: string): Promise<unknown> => {
    if (path.includes('/pulls/')) return { head: { sha: head } };
    head = new URLSearchParams(path.split('?')[1]).get('head_sha')!;
    return readRuns();
  };
  return { readRuns, confirm: createChecksConfirmer(() => ghApi) };
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('createChecksConfirmer (PAN-6339)', () => {
  it('shares one read between waits, spaces the next, and keeps a confirmed head until its rows change', async () => {
    const { readRuns, confirm } = github(async () => runs('in_progress', null));
    const both = await Promise.all([confirm(KEY, row, snapshot), confirm(KEY, row, snapshot)]);
    expect(both.map(({ checks }) => checks)).toEqual(['pending', 'pending']);
    expect(readRuns).toHaveBeenCalledTimes(1);

    readRuns.mockImplementation(async () => runs('completed', 'success'));
    expect((await confirm(KEY, row, snapshot)).checks).toBe('pending');
    await vi.advanceTimersByTimeAsync(CONFIRM_SPACING_MS);
    const next = await Promise.all([confirm(KEY, row, snapshot), confirm(KEY, row, snapshot)]);
    expect(next.map(({ checks }) => checks)).toEqual(['green', 'green']);
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect((await confirm(KEY, row, snapshot)).checks).toBe('green');
    expect(readRuns).toHaveBeenCalledTimes(2);

    await confirm(KEY, { ...row, headRefOid: 'sha-2' }, snapshot);
    expect(readRuns).toHaveBeenCalledTimes(3);
  });

  it('runs a queued confirmation as the one who asked for it, not as the one before (PAN-7561)', async () => {
    const seen: string[] = [];
    let release = () => {};
    const held = new Promise<void>((resolve) => { release = resolve; });
    const confirm = createChecksConfirmer(() => async (path) => {
      const [, number] = /head_sha=sha-(\d+)/.exec(path) ?? [];
      if (number) seen.push(`${number} ${isDeliberate()}`);
      await held;
      return path.includes('/pulls/') ? { head: { sha: 'x' } } : runs('completed', 'success');
    });
    const ask = (number: number) => confirm({ ...KEY, number }, { ...row, headRefOid: `sha-${number}` }, snapshot);
    const all = Array.from({ length: CONFIRM_CONCURRENCY + 1 }, (_, index) => (index < CONFIRM_CONCURRENCY ? asAsked(() => ask(index)) : ask(index)));
    release();
    await Promise.all(all);
    expect(seen[0]).toBe('0 true');
    expect(seen.filter((line) => line.startsWith(`${CONFIRM_CONCURRENCY} `))).toEqual([`${CONFIRM_CONCURRENCY} false`]);
  });

  it('spaces the reads of one PR also when its rows or head change (PAN-6867)', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { readRuns, confirm } = github(async () => runs('completed', 'success'));
    const unknown = { ...snapshot, mergeable: null } as PullRequestSnapshot;
    expect((await confirm(KEY, row, snapshot)).checks).toBe('green');
    // Two readers disagree on `mergeable`: the second is not answered with the first one's green.
    expect((await confirm(KEY, row, unknown)).checks).toBe('pending');
    expect(readRuns).toHaveBeenCalledTimes(1);
    expect((await confirm({ ...KEY, number: 43 }, row, snapshot)).checks).toBe('green');
    expect((await confirm(KEY, row, snapshot)).checks).toBe('green');
    expect(readRuns).toHaveBeenCalledTimes(2);

    await vi.advanceTimersByTimeAsync(CONFIRM_SPACING_MS);
    readRuns.mockRejectedValueOnce(new Error('HTTP 502'));
    expect((await confirm(KEY, row, unknown)).checks).toBe('pending');
    await vi.advanceTimersByTimeAsync(CONFIRM_RETRY_MS - 1);
    expect((await confirm(KEY, { ...row, headRefOid: 'sha-2' }, snapshot)).checks).toBe('pending');
    expect(readRuns).toHaveBeenCalledTimes(3);
    await vi.advanceTimersByTimeAsync(1);
    expect((await confirm(KEY, { ...row, headRefOid: 'sha-2' }, snapshot)).checks).toBe('green');
  });

  it('bounds the reads in flight, and answers a confirmed head without waiting for them (PAN-6867)', async () => {
    const { readRuns, confirm } = github(async () => runs('completed', 'success'));
    await confirm(KEY, row, snapshot);
    readRuns.mockClear();
    readRuns.mockImplementation(async () => {
      await new Promise((resolve) => setTimeout(resolve, 15_000)); // wall-clock-ok: simulated latency on fake timers
      return runs('completed', 'success');
    });
    const slow = Promise.all(Array.from({ length: CONFIRM_CONCURRENCY + 1 }, (_, index) => confirm({ ...KEY, number: 100 + index }, row, snapshot)));
    await vi.advanceTimersByTimeAsync(0);
    expect(readRuns).toHaveBeenCalledTimes(CONFIRM_CONCURRENCY);
    expect((await confirm(KEY, row, snapshot)).checks).toBe('green');
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await slow).every(({ checks }) => checks === 'green')).toBe(true);
  });

  it('a failed read is pending, and is tried again after a minute', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { readRuns, confirm } = github(async () => { throw new Error('HTTP 502'); });
    expect((await confirm(KEY, row, snapshot)).checks).toBe('pending');
    readRuns.mockImplementation(async () => runs('completed', 'success'));
    await vi.advanceTimersByTimeAsync(CONFIRM_RETRY_MS - 1);
    expect((await confirm(KEY, row, snapshot)).checks).toBe('pending');
    await vi.advanceTimersByTimeAsync(1);
    expect((await confirm(KEY, row, snapshot)).checks).toBe('green');
  });

  it.each(['github.com', 'ghe.example.com'])('names the host %s in every read, so GH_HOST cannot redirect it (PAN-6867)', async (host) => {
    runGh.mockImplementation(async (args: string[]) => ({
      stdout: JSON.stringify(args[1]!.includes('/pulls/') ? { head: { sha: 'sha-1' } } : runs('completed', 'success')),
    }));
    expect((await confirmChecks({ ...KEY, host }, row, snapshot)).checks).toBe('green');
    const hosts = runGh.mock.calls.map(([args]) => (args as string[]).slice(2));
    expect(hosts).toEqual([['--hostname', host], ['--hostname', host]]);
    runGh.mockReset();
  });

  it('leaves a merged PR and a PR whose rows do not pass alone', async () => {
    const { readRuns, confirm } = github(async () => runs('completed', 'success'));
    const merged = { ...snapshot, state: 'merged' } as PullRequestSnapshot;
    const red = { ...snapshot, checks: 'red' } as PullRequestSnapshot;
    expect(await confirm(KEY, row, merged)).toBe(merged);
    expect(await confirm(KEY, { ...row, statusCheckRollup: [{ status: 'COMPLETED', conclusion: 'FAILURE' }] }, red)).toBe(red);
    expect(readRuns).not.toHaveBeenCalled();
  });
});

describe('the lane of a confirmation (PAN-7396)', () => {
  it('is one that low-data mode lets through, and foreground stays foreground', async () => {
    const lanes: unknown[] = [];
    const confirm = createChecksConfirmer(() => async (path) => {
      lanes.push(currentNetworkLane());
      return path.includes('/pulls/') ? { head: { sha: 'sha-1' } } : runs('completed', 'success');
    });
    expect((await withNetworkLane('background', () => confirm(KEY, row, snapshot))).checks).toBe('green');
    expect((await withNetworkLane('foreground', () => confirm({ ...KEY, number: 43 }, row, snapshot))).checks).toBe('green');
    expect(new Set(lanes.slice(0, 2))).toEqual(new Set(['pulse']));
    expect(new Set(lanes.slice(2))).toEqual(new Set(['foreground']));
  });
});
