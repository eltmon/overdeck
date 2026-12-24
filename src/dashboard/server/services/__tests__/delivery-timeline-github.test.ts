/** PAN-7338: which pull request a merge was, and when its CI jobs waited and ran. */
import { describe, expect, it, vi } from 'vitest';

import { findMergedPullRequest, readCiIntervals } from '../delivery-timeline-github.js';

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
