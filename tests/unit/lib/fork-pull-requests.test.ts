/**
 * PAN-6285: every `gh pr list` reader that picks a PR by branch name skips a
 * fork's PR, also when it is listed first. `gh` is a fake; nothing is written.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn() }));

vi.mock('../../../src/lib/github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../../../src/lib/github-app-installations.js', () => ({ appCoversRepo: async () => false }));
vi.mock('../../../src/lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/tracker-utils.js')>()),
  resolveGitHubPullRequestRepo: () => ({ owner: 'acme', repo: 'demo' }),
  resolveGitHubIssue: () => ({ isGitHub: true, owner: 'acme', repo: 'demo', prefix: 'PAN', number: 1 }),
}));
vi.mock('../../../src/lib/overdeck/pr-cache-policy.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../src/lib/overdeck/pr-cache-policy.js')>()),
  shouldListPullRequests: async () => true,
}));
vi.mock('../../../src/lib/overdeck/github-listing-repos.js', () => ({ gitHubRepoForListing: async () => 'acme/demo' }));

import { findBranchPr } from '../../../src/dashboard/server/services/explorer/edit-workspace-gh.js';
import { verifyMergedBeforeLifecycle } from '../../../src/lib/cloister/merge-verification.js';
import { closeResidueConventionPrs } from '../../../src/lib/lifecycle/pr-residue.js';
import { readOpenRepoPullRequests, readRepoPullRequests, setOpenListingObserver } from '../../../src/lib/overdeck/pr-listing.js';

const FORK = { number: 9001, headRefName: 'feature/pan-1', url: 'https://github.com/acme/demo/pull/9001', isCrossRepository: true };
const OWN = { number: 12, headRefName: 'feature/pan-1', url: 'https://github.com/acme/demo/pull/12', isCrossRepository: false };
const answer = (...rows: object[]) => mocks.runGh.mockResolvedValue({ stdout: JSON.stringify(rows) });

beforeEach(() => {
  mocks.runGh.mockReset();
});

describe('a fork PR on an issue branch name (PAN-6285)', () => {
  it('is in no listing, while the state comparison still sees it', async () => {
    answer({ ...FORK, state: 'OPEN' }, { ...OWN, state: 'OPEN' });
    const observed: number[] = [];
    setOpenListingObserver(({ rows }) => observed.push(...rows.map((row) => row.number!)));
    try {
      expect((await readOpenRepoPullRequests('/repos/fork-open'))?.map((row) => row.number)).toEqual([12]);
      expect((await readRepoPullRequests('/repos/fork-open'))?.map((row) => row.number)).toEqual([12]);
    } finally {
      setOpenListingObserver(null);
    }
    expect(observed).toEqual([9001, 12]);
    for (const [args] of mocks.runGh.mock.calls) expect(args).toEqual(expect.arrayContaining(['--repo', 'acme/demo', '--json', expect.stringContaining('isCrossRepository')]));
  });

  it('is never closed as an issue\'s leftover PR', async () => {
    answer(FORK, OWN);
    await closeResidueConventionPrs({ issueId: 'PAN-1', projectPath: '/repos/demo', github: { repos: ['acme/demo'] } });
    const closed = mocks.runGh.mock.calls.map(([args]) => args as string[]).filter((args) => args[1] === 'close').map((args) => args[2]);
    expect(new Set(closed)).toEqual(new Set(['12']));
  });

  it('does not prove an issue merged', async () => {
    answer({ ...FORK, state: 'MERGED', mergedAt: '2026-12-20T00:00:00Z' });
    await expect(verifyMergedBeforeLifecycle('PAN-1', '/repos/demo')).resolves.toMatchObject({ merged: false });
    answer({ ...FORK, state: 'MERGED', mergedAt: '2026-12-20T00:00:00Z' }, { ...OWN, state: 'MERGED', mergedAt: '2026-12-19T00:00:00Z' });
    await expect(verifyMergedBeforeLifecycle('PAN-1', '/repos/demo')).resolves.toEqual({ merged: true, reason: 'GitHub PR #12 is merged' });
  });

  it('is not an edit workspace\'s PR', async () => {
    const gh = async () => ({ stdout: JSON.stringify([{ ...FORK, state: 'OPEN' }, { ...OWN, state: 'OPEN' }]), stderr: '' });
    await expect(findBranchPr(gh, 'acme/demo', 'feature/pan-1', '/repos/demo')).resolves.toMatchObject({ number: 12 });
  });
});
