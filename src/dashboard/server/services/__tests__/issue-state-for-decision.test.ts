/** PAN-7749: "this branch has no merged pull request" is kept for showing states. Whatever decides, merges or deletes never reads it. */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const PATH = '/projects/repo';
const mocks = vi.hoisted(() => ({ runGh: vi.fn(), readKept: vi.fn() }));
vi.mock('../../../../lib/github-quota/run-gh.js', () => ({ runGh: mocks.runGh }));
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  findProjectByPath: () => ({ name: 'repo', path: PATH, github_repo: 'O/Repo', tracker: 'github' }),
  resolveProjectFromIssueSync: () => ({ projectPath: PATH, projectName: 'repo' }),
}));
vi.mock('../../../../lib/background-exec.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/background-exec.js')>()),
  backgroundExecFile: vi.fn(async (_file: string, args: string[]) => ({ stdout: args.includes('get-url') ? 'https://github.com/O/Repo.git' : 'origin\n', stderr: '' })),
}));
vi.mock('../../../../lib/cloister/issue-closed.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/cloister/issue-closed.js')>()),
  confirmClosedForRemoval: async () => 'the tracker says that it is open',
}));
vi.mock('../backend-inventory.js', () => ({ getBackendPanes: async () => [] }));
vi.mock('../issue-service-singleton.js', () => ({ getSharedIssueService: () => ({ getTrackerIssue: () => ({ open: true, labels: [] }) }) }));
vi.mock('../../../../lib/overdeck/feature-branch-cache.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/overdeck/feature-branch-cache.js')>()),
  readFeatureBranchCached: async () => null, readFeatureBranchesCached: async () => new Map(),
}));
vi.mock('../../../../lib/overdeck/pr-listing.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../lib/overdeck/pr-listing.js')>();
  mocks.readKept.mockImplementation(actual.readMergedPullRequestForBranch);
  return { ...actual, readMergedPullRequestForBranch: mocks.readKept };
});

import { setGitHubLocalState, type GitHubLocalState } from '../../../../lib/github-state/local-state.js';
import { invalidateRepoPullRequests, readMergedPullRequestForBranch, resetMergedPullRequestCacheForTests } from '../../../../lib/overdeck/pr-listing.js';
import { resetLocalListingForTests } from '../../../../lib/overdeck/pr-listing-local.js';
import { loadIssueStatesForProject } from '../derived-issue-state.js';
import { getIssueStateBeforeMerge, getIssueStateForDecision, isIssueFinishedNow } from '../issue-state-for-decision.js';

const mergedRow = { number: 7, url: 'https://github.com/O/Repo/pull/7', state: 'MERGED', mergedAt: '2026-12-28T00:00:00Z', headRefName: 'feature/pan-7', isCrossRepository: false };
let withdraw: () => void;

beforeEach(async () => {
  resetMergedPullRequestCacheForTests();
  resetLocalListingForTests();
  invalidateRepoPullRequests(PATH);
  // The local state is a moment behind: it holds the repository, and no pull request of this branch.
  const none = () => ({ value: [], confirmedAt: Date.now(), restored: false });
  withdraw = setGitHubLocalState({
    openPullRequests: none, finishedPullRequests: none, pullRequest: () => null, pullRequestByHead: () => null,
    issuesChangedAt: () => null, defaultBranch: () => null, refresh: async () => undefined, hold: () => () => undefined, onChange: () => () => undefined,
  } as GitHubLocalState);
  mocks.runGh.mockReset().mockResolvedValue({ stdout: '[]', stderr: '' });
  expect(await readMergedPullRequestForBranch(PATH, 'feature/pan-7')).toBeNull();
  mocks.readKept.mockClear();
  // It merged a moment ago, and only GitHub knows.
  mocks.runGh.mockImplementation(async (args: string[]) => ({ stdout: JSON.stringify(args.includes('open') ? [] : [mergedRow]), stderr: '' }));
});
afterEach(() => { withdraw(); });

describe('a kept "none" (PAN-7749)', () => {
  it('is what a page shows', async () => {
    const shown = await loadIssueStatesForProject(PATH, ['PAN-7'], { perIssuePrIds: new Set(['PAN-7']) });
    expect(shown.get('PAN-7')?.state).not.toBe('merged');
    expect(mocks.readKept).toHaveBeenCalled();
  });

  it.each([
    ['a decision', () => getIssueStateForDecision('PAN-7')],
    ['a merge', () => getIssueStateBeforeMerge('PAN-7')],
    ['a deletion', () => isIssueFinishedNow('PAN-7')],
  ])('is not read by %s', async (_who, ask) => {
    await ask();
    expect(mocks.readKept).not.toHaveBeenCalled();
  });

  it('does not stop a deletion from learning from GitHub that the branch merged a moment ago', async () => {
    await expect(isIssueFinishedNow('PAN-7')).resolves.toBe(true);
  });
});
