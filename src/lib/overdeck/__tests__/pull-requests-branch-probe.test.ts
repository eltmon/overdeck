/**
 * PAN-6442 FR-20: an OPEN PR on the first branch candidate ends the probe, so
 * the common case makes one lookup instead of two. Otherwise the remaining
 * candidates are probed and ranked exactly as before (OPEN, then the newest
 * MERGED, then the rest).
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runGh: vi.fn(),
  lookupPullRequestForBranch: vi.fn(),
  adoptedHomePullRequest: vi.fn<(issueId: string) => number | null>(() => null),
}));

vi.mock('../../workspace-manager/issue-members.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../workspace-manager/issue-members.js')>()),
  adoptedHomePullRequest: mocks.adoptedHomePullRequest,
}));

vi.mock('../../github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../../github-pr-lookup.js', () => ({
  githubPrLookupSource: () => 'gh pr list',
  lookupPullRequestForBranch: mocks.lookupPullRequestForBranch,
}));
vi.mock('../../tracker-utils.js', () => ({
  resolveGitHubPullRequestRepo: () => ({ owner: 'o', repo: 'r' }),
}));
vi.mock('../../../dashboard/server/services/pr-tab-cache.js', () => ({
  getCachedIssuePrTabResponse: () => null,
  getIssuePrTabCacheGeneration: () => 0,
  setCachedIssuePrTabResponse: () => undefined,
}));

import { fetchIssuePullRequest } from '../pull-requests.js';

type Pr = { number: number; state: string; mergedAt: string | null };

function branchPrs(byBranch: Record<string, Pr | null>): void {
  mocks.lookupPullRequestForBranch.mockImplementation(async (_owner: string, _repo: string, branch: string) => byBranch[branch] ?? null);
}

const probedBranches = () => mocks.lookupPullRequestForBranch.mock.calls.map(([, , branch]) => branch);
const viewedPr = () => (mocks.runGh.mock.calls[0]![0] as string[])[2];

describe('PR branch probe (PAN-6442)', () => {
  beforeEach(() => {
    mocks.lookupPullRequestForBranch.mockReset();
    mocks.runGh.mockReset();
    mocks.runGh.mockImplementation(async (args: string[]) => ({ stdout: JSON.stringify({ number: Number(args[2]) }) }));
  });

  it('an OPEN feature PR is returned without probing strike/', async () => {
    branchPrs({ 'feature/pan-6442': { number: 10, state: 'OPEN', mergedAt: null }, 'strike/pan-6442': { number: 11, state: 'MERGED', mergedAt: '2026-12-01T00:00:00Z' } });

    await fetchIssuePullRequest('PAN-6442');

    expect(probedBranches()).toEqual(['feature/pan-6442']);
    expect(viewedPr()).toBe('10');
  });

  it('a preferBranch OPEN PR is returned without other probes', async () => {
    branchPrs({ 'strike/pan-6442': { number: 11, state: 'OPEN', mergedAt: null }, 'feature/pan-6442': { number: 10, state: 'OPEN', mergedAt: null } });

    await fetchIssuePullRequest('PAN-6442', { preferBranch: 'strike/pan-6442' });

    expect(probedBranches()).toEqual(['strike/pan-6442']);
    expect(viewedPr()).toBe('11');
  });

  it('a closed feature and merged strike still rank merged first', async () => {
    branchPrs({ 'feature/pan-6442': { number: 10, state: 'CLOSED', mergedAt: null }, 'strike/pan-6442': { number: 11, state: 'MERGED', mergedAt: '2026-12-01T00:00:00Z' } });

    await fetchIssuePullRequest('PAN-6442');

    expect(probedBranches()).toEqual(['feature/pan-6442', 'strike/pan-6442']);
    expect(viewedPr()).toBe('11');
  });

  it('an adopted home reads the adopted PR, not a PR on feature/ (PAN-7123)', async () => {
    mocks.adoptedHomePullRequest.mockReturnValue(42);
    branchPrs({ 'feature/pan-6442': { number: 10, state: 'OPEN', mergedAt: null } });

    await fetchIssuePullRequest('PAN-6442');
    await fetchIssuePullRequest('PAN-6442', { preferBranch: 'feature/pan-6442' });

    expect(probedBranches()).toEqual([]);
    expect(mocks.runGh.mock.calls.map(([args]) => (args as string[])[2])).toEqual(['42', '42']);
    mocks.adoptedHomePullRequest.mockReturnValue(null);
  });
});
