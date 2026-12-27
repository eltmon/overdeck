/** PAN-7338: which pull request a merge was, and when its CI jobs waited and ran. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GitHubBudget, setGitHubBudgetDoor } from '../../../../lib/github-quota/budget.js';
import { gitHubNetworkCall } from '../../../../lib/github-quota/github-door.js';
import { flushKeptAnswers } from '../../../../lib/kept-answers.js';
import { resetBreakersForTests } from '../../../../lib/network/breaker.js';
import { resetNetworkCallsForTests } from '../../../../lib/network/network-call.js';
import { addToWireTally } from '../../../../lib/network/wire-count.js';
import { findMergedPullRequest, forgetKeptRuns, keptRunsOf, readCiIntervals, resetKeptRunsForTests, whenRoom } from '../delivery-timeline-github.js';

const T0 = Date.parse('2026-12-20T10:00:00.000Z');
const iso = (ms: number) => new Date(T0 + ms).toISOString();
const pull = (number: number, createdMs: number, mergedMs: number | null) =>
  ({ number, created_at: iso(createdMs), merged_at: mergedMs === null ? null : iso(mergedMs) });
const job = (patch: Record<string, unknown> = {}) => ({
  conclusion: 'success', runner_name: 'runner-1', created_at: iso(1_000), started_at: iso(3_000), completed_at: iso(9_000), ...patch,
});
const at = (from: number, to: number) => [T0 + from, T0 + to];

/** Answers each path from `pages`, by the first key the path contains. */
const api = (pages: Record<string, unknown>) => vi.fn(async (path: string) => {
  const key = Object.keys(pages).find((part) => path.includes(part));
  if (!key) throw new Error(`unexpected ${path}`);
  return pages[key];
});

describe('findMergedPullRequest', () => {
  it('returns the latest pull request merged at most 60 s after the journal entry, and the merge before it', async () => {
    const gh = api({ '/pulls?': [pull(3, 700_000, 900_000), pull(4, 650_000, null), pull(1, 0, 100_000), pull(2, 200_000, 560_000)] });
    expect(await findMergedPullRequest('eltmon/overdeck', 'feature/pan-1', T0 + 500_000, gh)).toEqual({
      number: 2, openedAt: T0 + 200_000, mergedAt: T0 + 560_000, previousMergedAt: T0 + 100_000,
    });
    expect(gh).toHaveBeenCalledWith('repos/eltmon/overdeck/pulls?state=closed&head=eltmon%3Afeature%2Fpan-1&per_page=100');
  });

  it('returns null when no merge matches, and no previous merge for the first one', async () => {
    const gh = api({ '/pulls?': [pull(1, 0, 100_000), pull(2, 0, null)] });
    expect(await findMergedPullRequest('eltmon/overdeck', 'b', T0 + 39_999, gh)).toBeNull();
    expect(await findMergedPullRequest('eltmon/overdeck', 'b', T0 + 40_000, gh)).toMatchObject({ number: 1, previousMergedAt: null });
  });
});

describe('readCiIntervals', () => {
  const read = (gh: ReturnType<typeof api>) => readCiIntervals('eltmon/overdeck', 'feature/pan-1', T0, T0 + 20_000, gh);
  const oneRun = { workflow_runs: [{ id: 7, created_at: iso(500) }] };

  it('returns the wait for a runner and the run of each job', async () => {
    const jobs = [
      job(),
      job({ conclusion: 'skipped' }),
      job({ conclusion: 'cancelled', runner_name: '', completed_at: iso(5_000) }),
      job({ conclusion: null, completed_at: null }),
    ];
    expect(await read(api({ '/runs?': oneRun, '/runs/7/jobs': { total_count: 4, jobs } }))).toEqual({
      queued: [at(1_000, 3_000), at(1_000, 5_000), at(1_000, 3_000)],
      running: [at(3_000, 9_000), at(3_000, 20_000)],
    });
  });

  it('reads every page of jobs, and no run created outside the window', async () => {
    const gh = api({
      '/runs?': { workflow_runs: [{ id: 9, created_at: iso(20_001) }, { id: 7, created_at: iso(500) }, { id: 5, created_at: iso(-1) }] },
      '/runs/7/jobs?filter=all&per_page=100&page=1': { total_count: 101, jobs: Array.from({ length: 100 }, () => job()) },
      '/runs/7/jobs?filter=all&per_page=100&page=2': { total_count: 101, jobs: [job({ started_at: iso(4_000) })] },
    });
    const { queued } = await read(gh);
    expect(queued).toHaveLength(101);
    expect(queued.at(-1)).toEqual(at(1_000, 4_000));
    expect(gh).toHaveBeenCalledTimes(3);
  });

  it('reads the next page of runs while the oldest run of a page is inside the window', async () => {
    const page = (first: number, createdMs: number) => ({ workflow_runs: Array.from({ length: 100 }, (_, i) => ({ id: first + i, created_at: iso(createdMs) })) });
    const gh = api({
      'per_page=100&page=1': page(1_000, 500), 'per_page=100&page=2': page(2_000, -500), '/jobs?': { total_count: 0, jobs: [] },
    });
    // The jobs pages share the page number, so answer them first.
    const answer = vi.fn(async (path: string) => (path.includes('/jobs?') ? { total_count: 0, jobs: [] } : gh(path)));
    await readCiIntervals('eltmon/overdeck', 'feature/pan-1', T0, T0 + 20_000, answer);
    expect(gh).toHaveBeenCalledTimes(2);
    expect(answer).toHaveBeenCalledTimes(102);
  });

  it('returns nothing when no run exists, and rejects when GitHub cannot be read', async () => {
    expect(await read(api({ '/runs?': { workflow_runs: [] } }))).toEqual({ running: [], queued: [] });
    const down = vi.fn(async () => { throw new Error('quota pause'); });
    await expect(read(down)).rejects.toThrow('quota pause');
    await expect(read(api({ '/runs?': oneRun }))).rejects.toThrow('unexpected');
    await expect(findMergedPullRequest('eltmon/overdeck', 'b', T0, down)).rejects.toThrow('quota pause');
  });
});

describe('the reads of a past merge (PAN-7573)', () => {
  const MINUTE = 60_000;
  const RUNS = 24;
  let home: string;
  let asked: string[];
  let runs: Array<{ id: number; created_at: string; status: string; updated_at: string }>;
  const github = async (path: string): Promise<unknown> => {
    asked.push(path);
    const [, id] = /runs\/(\d+)\/jobs/.exec(path) ?? [];
    return id ? { total_count: 1, jobs: [job({ started_at: iso(3_000 + Number(id)) })] } : { workflow_runs: runs };
  };
  const jobReads = () => asked.filter((path) => path.includes('/jobs')).length;
  const read = (ghApi = github) => readCiIntervals('o/r', 'feature/pan-1', T0, T0 + 20_000, ghApi, keptRunsOf('PAN-1:5'));

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'timeline-jobs-'));
    vi.stubEnv('OVERDECK_HOME', home);
    resetKeptRunsForTests();
    asked = [];
    runs = Array.from({ length: RUNS }, (_, index) => ({ id: index + 1, created_at: iso(500), status: 'completed', updated_at: iso(9_000) }));
  });
  afterEach(async () => {
    vi.useRealTimers();
    await flushKeptAnswers();
    setGitHubBudgetDoor(null);
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  });

  it('are never refused, and leave places for others', async () => {
    vi.useFakeTimers({ now: T0 });
    resetBreakersForTests();
    resetNetworkCallsForTests();
    const budget = new GitHubBudget({ startedAt: T0 - 10 * MINUTE, enforced: true, log: () => undefined });
    setGitHubBudgetDoor(budget);
    let least = Infinity;
    const metered = (path: string) => gitHubNetworkCall({ caller: 'ci-repair', write: false }, async () => {
      addToWireTally({ requests: 1, connections: 0, estimated: false });
      least = Math.min(least, budget.freePlaces());
      return github(path);
    });
    // Without the wait, the same reads are refused.
    await expect(read(metered)).rejects.toMatchObject({ reason: 'budget' });
    forgetKeptRuns('PAN-1:5');
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    [asked, least] = [[], Infinity];
    const done = read(whenRoom(metered, () => budget.freePlaces()));
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect((await done).running).toHaveLength(RUNS);
    expect(asked).toHaveLength(RUNS + 1);
    expect(least).toBeGreaterThanOrEqual(6);
  });

  it('go one by one after 5 minutes each when there is never room, and at once without a budget', async () => {
    vi.useFakeTimers({ now: T0 });
    const gh = vi.fn(async () => 'answer');
    const full = whenRoom(gh, () => 6)('path');
    await vi.advanceTimersByTimeAsync(5 * MINUTE - 1);
    expect(gh).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await full).toBe('answer');
    for (const free of [null, 7]) expect(await whenRoom(gh, () => free)('path')).toBe('answer');
  });

  it('go on where they stopped, also after a restart, and give the times of one full read', async () => {
    const whole = await read();
    forgetKeptRuns('PAN-1:5');
    asked = [];
    await expect(read(async (path) => { if (jobReads() === 10) throw new Error('refused'); return github(path); })).rejects.toThrow('refused');
    await flushKeptAnswers();
    resetKeptRunsForTests(); // As a restart: only the file is left.
    asked = [];
    expect(await read()).toEqual(whole);
    expect(jobReads()).toBe(RUNS - 10);
    forgetKeptRuns('PAN-1:5');
    asked = [];
    await read();
    expect(jobReads()).toBe(RUNS);
  });

  it('read a run again that ran again since, and keep none that is not finished', async () => {
    runs = runs.slice(0, 3);
    runs[1]!.status = 'in_progress';
    await read();
    runs[1]!.status = 'completed'; // Its jobs were read while some still ran.
    runs[2]!.updated_at = iso(12_000);
    asked = [];
    await read();
    expect(asked.filter((path) => path.includes('/jobs')).map((path) => /runs\/(\d+)/.exec(path)![1])).toEqual(['2', '3']);
  });
});
