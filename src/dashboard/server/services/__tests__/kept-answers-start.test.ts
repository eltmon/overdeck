/** PAN-7749: the kept answers with the real issue service, for an old ticket that no poll returns. Only such tickets are asked about. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ runGh: vi.fn(), ticket: vi.fn(), service: null as unknown }));
vi.mock('../../../../lib/github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../../../../lib/overdeck/github-listing-repos.js', () => ({ gitHubRepoForListing: async () => 'o/web' }));
vi.mock('../../../../lib/overdeck/feature-branch-cache.js', async (original) => ({ ...await original<object>(), readFeatureBranchCached: async () => null }));
vi.mock('../../../../lib/overdeck/pr-cache-policy.js', async (original) => ({ ...await original<object>(), shouldListPullRequests: async () => true }));
vi.mock('../issue-title-fallback.js', async (original) => ({ ...await original<object>(), resolveMissingIssue: mocks.ticket }));
vi.mock('../issue-service-singleton.js', () => ({ getSharedIssueService: () => mocks.service }));

import { setGitHubLocalState, type GitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { flushKeptAnswers } from '../../../../lib/kept-answers.js';
import { readMergedPullRequestForBranch, resetMergedPullRequestCacheForTests } from '../../../../lib/overdeck/pr-listing.js';
import { IssueDataService } from '../issue-data-service.js';
import { readIssueMrUrl, resetIssueMrUrlForTests } from '../issue-mr-url.js';
import { startKeptAnswers } from '../kept-answers-start.js';

const ticket = (updatedAt: string) => ({
  id: 'id-7', ref: 'PAN-7', title: 'An old ticket', description: 'x', state: 'closed', labels: [], tracker: 'github', url: 'https://github.com/o/web/issues/7',
  createdAt: '2026-01-01T00:00:00Z', updatedAt,
});

describe('an old ticket that no poll returns (PAN-7749)', () => {
  let home: string;
  let withdraw: () => void;
  const originalHome = process.env.OVERDECK_HOME;
  const start = async () => {
    resetMergedPullRequestCacheForTests();
    resetIssueMrUrlForTests();
    mocks.service = new IssueDataService({ getStale: () => null } as never);
    startKeptAnswers({ isPeerDashboard: false });
  };
  const hold = async (updatedAt: string) => {
    mocks.ticket.mockResolvedValue(ticket(updatedAt));
    await (mocks.service as IssueDataService).backfillIssue('PAN-7');
  };
  const looks = [
    ['whether its branch merged', () => readMergedPullRequestForBranch('/repos/web', 'feature/pan-7')],
    ['the address of its pull request', () => readIssueMrUrl('PAN-7', '/repos/web', { derivedUrl: async () => null })],
  ] as const;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'kept-answers-start-'));
    process.env.OVERDECK_HOME = home;
    mocks.runGh.mockReset().mockImplementation(async (args: string[]) => {
      if (args[1] === 'view') throw Object.assign(new Error('gh failed'), { stderr: 'no pull requests found for branch "feature/pan-7"' });
      return { stdout: '[]', stderr: '' };
    });
    const none = () => ({ value: [], confirmedAt: Date.now(), restored: false }); // wall-clock-ok: only a date
    withdraw = setGitHubLocalState({
      openPullRequests: none, finishedPullRequests: none, pullRequest: () => null, pullRequestByHead: () => null, issuesChangedAt: () => null, defaultBranch: () => null,
      refresh: async () => undefined, hold: () => () => undefined, onChange: () => () => undefined,
    } as GitHubLocalState);
    await start();
    await hold('2026-07-10T00:00:00Z');
  });
  afterEach(async () => {
    await flushKeptAnswers();
    withdraw();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it.each(looks)('asks again %s when the ticket changed, in the process and over a restart, and not before', async (_what, look) => {
    const asked = () => mocks.runGh.mock.calls.length;
    await look();
    await look();
    expect(asked()).toBe(1);

    await hold('2026-12-28T00:00:00Z');
    await look();
    await look();
    expect(asked()).toBe(2);

    await flushKeptAnswers();
    await start();
    await look();
    await hold('2026-12-28T00:00:00Z');
    await look();
    expect(asked()).toBe(2);
    await hold('2026-12-28T01:00:00Z');
    await look();
    expect(asked()).toBe(3);
  });
});
