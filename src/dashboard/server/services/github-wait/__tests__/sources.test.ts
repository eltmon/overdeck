import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { GhPrRow } from '../../../../../lib/overdeck/pr-listing.js';

vi.mock('../../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../../lib/projects.js')>()),
  findProjectByPath: () => ({ name: 'Overdeck', path: '/repo', github_repo: 'eltmon/overdeck' }),
  resolveProjectFromIssueSync: (id: string) => (id.toUpperCase().startsWith('PAN-') ? { projectKey: 'overdeck', projectName: 'Overdeck', projectPath: '/repo' } : null),
}));

import { BEFORE_CI } from '../../../../../lib/ci/__tests__/check-rows.fixture.js';
import { createChecksConfirmer } from '../../pr-checks-confirm.js';
import { existingDataSource, GitHubStateUnavailable } from '../sources.js';

const KEY = { host: 'github.com', repository: 'Eltmon/Overdeck', number: 42 };
const row = (overrides: Partial<GhPrRow> = {}): GhPrRow => ({
  number: 42, url: 'https://github.com/eltmon/overdeck/pull/42', title: 'A change', state: 'OPEN', mergeable: 'MERGEABLE',
  headRefName: 'feature/pan-7', headRefOid: 'sha-1', baseRefName: 'main', reviewDecision: 'APPROVED', statusCheckRollup: [], ...overrides,
});
const source = (readListing: () => Promise<readonly GhPrRow[] | null>, readUnlisted = vi.fn(async (): Promise<GhPrRow | null> => null)) =>
  existingDataSource({ readListing, readUnlisted, listingPath: async () => '/repo' });

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('existingDataSource().readPr (PAN-6698 WI-6)', () => {
  it('reads a listed PR from the cached listing; one with no checks yet is pending, not green', async () => {
    const readUnlisted = vi.fn(async () => null);
    const view = await source(async () => [row()], readUnlisted).readPr(KEY);
    expect(view).toMatchObject({
      key: { repository: 'eltmon/overdeck', number: 42 }, headSha: 'sha-1', version: 1,
      snapshot: { state: 'open', checks: 'pending', reviewState: 'approved', mergeable: true },
    });
    expect(readUnlisted).not.toHaveBeenCalled();
  });

  it('raises the version only when the PR changed', async () => {
    let current = row();
    const from = source(async () => [current]);
    const versions = [(await from.readPr(KEY))!.version];
    await vi.advanceTimersByTimeAsync(5_000);
    versions.push((await from.readPr(KEY))!.version);
    current = row({ headRefOid: 'sha-2' });
    versions.push((await from.readPr(KEY))!.version);
    expect(versions).toEqual([1, 1, 2]);
  });

  it('reads an unlisted PR alone, at most once a minute, with its head sha', async () => {
    const readUnlisted = vi.fn(async () => row({ number: 42, headRefOid: 'sha-9' }));
    const from = source(async () => [], readUnlisted);
    expect((await from.readPr(KEY))?.headSha).toBe('sha-9');
    await vi.advanceTimersByTimeAsync(59_000);
    await from.readPr(KEY);
    expect(readUnlisted).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await from.readPr(KEY);
    expect(readUnlisted).toHaveBeenCalledTimes(2);
  });

  it('tells a failed listing apart from an unknown PR, and serves the last view over a failure', async () => {
    let rows: readonly GhPrRow[] | null = null;
    const from = source(async () => rows);
    await expect(from.readPr(KEY)).rejects.toBeInstanceOf(GitHubStateUnavailable);
    rows = [];
    await expect(from.readPr({ ...KEY, number: 43 })).resolves.toBeNull();
    rows = [row()];
    await from.readPr(KEY);
    rows = null;
    expect((await from.readPr(KEY))?.headSha).toBe('sha-1');
  });
});

describe('existingDataSource().readPr, checks confirmed (PAN-6339)', () => {
  it.each([['listed', [row({ statusCheckRollup: [...BEFORE_CI] })]], ['unlisted', []]] as const)('a %s PR with green rows waits for its CI run', async (_name, listing) => {
    let runs: unknown[] = [];
    const ghApi = vi.fn(async (path: string) => (path.includes('/pulls/') ? { head: { sha: 'sha-1' } } : path.includes('/actions/runs')
      ? { workflow_runs: runs } : { workflows: [{ path: '.github/workflows/ci.yml', state: 'active' }] }));
    const from = existingDataSource({
      readListing: async () => listing, readUnlisted: async () => row({ statusCheckRollup: [...BEFORE_CI] }), listingPath: async () => '/repo',
      confirmChecks: createChecksConfirmer(() => ghApi),
    });
    vi.setSystemTime(new Date('2026-12-19T21:45:43Z'));
    expect((await from.readPr(KEY))?.snapshot.checks).toBe('pending');
    runs = [{ id: 1, path: '.github/workflows/ci.yml', status: 'completed', conclusion: 'success' }];
    await vi.advanceTimersByTimeAsync(60_000);
    expect((await from.readPr(KEY))?.snapshot.checks).toBe('green');
  });
});

describe('existingDataSource().findIssuePr', () => {
  it('prefers the open PR of the feature branch, else the newest', async () => {
    const rows = [
      row({ number: 50, state: 'MERGED', url: 'https://github.com/eltmon/overdeck/pull/50' }),
      row({ number: 60, headRefName: 'feature/pan-8', url: 'https://github.com/eltmon/overdeck/pull/60' }),
      row(),
    ];
    expect((await source(async () => rows).findIssuePr('PAN-7'))?.number).toBe(42);
    expect((await source(async () => [rows[0]!, row({ state: 'CLOSED' })]).findIssuePr('pan-7'))?.number).toBe(50);
    expect(await source(async () => rows).findIssuePr('PAN-9')).toBeNull();
    expect(await source(async () => rows).findIssuePr('ZZZ-1')).toBeNull();
  });
});
