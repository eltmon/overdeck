/**
 * PAN-6442 FR-19: every `gh` read in pull-requests.ts goes through runGh (the
 * metered door with the quota pause gate), with the same arguments, timeout and
 * buffer it used with execFile.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runGh: vi.fn(),
  lookupPullRequestForBranch: vi.fn(),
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

import {
  fetchCommitCheckRuns,
  fetchIssueCheckRuns,
  fetchIssuePullRequest,
  fetchIssuePullRequestDiff,
  fetchRequiredStatusChecks,
} from '../pull-requests.js';

const prView = { number: 42, url: 'https://github.com/o/r/pull/42', headRefName: 'feature/pan-6442', headRefOid: 'abc123', mergeable: 'MERGEABLE', statusCheckRollup: [] };
const MB = 1024 * 1024;

describe('pull-requests gh reads go through runGh (PAN-6442)', () => {
  beforeEach(() => {
    mocks.runGh.mockReset();
    mocks.lookupPullRequestForBranch.mockReset();
    mocks.lookupPullRequestForBranch.mockResolvedValue({ number: 42, state: 'OPEN', mergedAt: null });
    mocks.runGh.mockImplementation(async (args: string[]) => {
      if (args[0] === 'pr' && args[1] === 'view') return { stdout: JSON.stringify(prView) };
      if (args[0] === 'pr' && args[1] === 'diff') return { stdout: 'diff --git a b' };
      if (String(args[1]).includes('required_status_checks')) return { stdout: JSON.stringify({ contexts: ['ci'] }) };
      return { stdout: JSON.stringify({ check_runs: [{ name: 'ci', status: 'completed', conclusion: 'success' }] }) };
    });
  });

  it('fetchIssuePullRequest, diff, check runs and required checks call runGh', async () => {
    await expect(fetchIssuePullRequest('PAN-6442')).resolves.toMatchObject({ pr: { number: 42 } });
    await expect(fetchIssuePullRequestDiff('PAN-6442')).resolves.toMatchObject({ diff: 'diff --git a b' });
    await expect(fetchIssueCheckRuns('PAN-6442')).resolves.toMatchObject({ summary: expect.anything() });
    await expect(fetchCommitCheckRuns('o', 'r', 'abc123')).resolves.toMatchObject({ successful: ['ci'] });
    await expect(fetchRequiredStatusChecks('o', 'r', 'main', ['fallback'])).resolves.toEqual(['ci']);

    const viewArgs = ['pr', 'view', '42', '--repo', 'o/r', '--json', expect.any(String)];
    const checkRunsArgs = ['api', 'repos/o/r/commits/abc123/check-runs?per_page=100', '-H', 'Accept: application/vnd.github+json'];
    expect(mocks.runGh.mock.calls).toEqual([
      // PAN-6698: PR reads default to `pr-facts`; the DoD commit reads are always `lifecycle`.
      [viewArgs, { fallbackCaller: 'pr-facts', timeout: 15000, maxBuffer: 8 * MB }],
      [['pr', 'diff', '42', '--repo', 'o/r', '--patch'], { fallbackCaller: 'pr-facts', timeout: 30000, maxBuffer: 16 * MB }],
      [viewArgs, { fallbackCaller: 'pr-facts', timeout: 15000, maxBuffer: 8 * MB }],
      [checkRunsArgs, { fallbackCaller: 'pr-facts', timeout: 15000, maxBuffer: 8 * MB }],
      [checkRunsArgs, { caller: 'lifecycle', timeout: 15000, maxBuffer: 8 * MB }],
      [['api', 'repos/o/r/branches/main/protection/required_status_checks', '-H', 'Accept: application/vnd.github+json'],
        { caller: 'lifecycle', timeout: 15000, maxBuffer: MB }],
    ]);
  });
});
