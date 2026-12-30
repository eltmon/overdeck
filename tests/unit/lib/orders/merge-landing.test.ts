/**
 * PAN-7353: the merge rule that releases a dependent. Every forge and project
 * read is a mock; nothing reaches `gh` or `glab`.
 */
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  resolveProjectReposForIssue: vi.fn(),
  getProjectSync: vi.fn(),
  peekRepoPullRequests: vi.fn(),
  readRepoPullRequests: vi.fn(),
  readEveryOpenPullRequest: vi.fn(),
  peekRepoMergeRequests: vi.fn(),
  readRepoMergeRequests: vi.fn(),
  glabApi: vi.fn(),
  findMergedArtifact: vi.fn(),
}));

vi.mock('../../../../src/lib/project-repos.js', () => ({
  resolveProjectReposForIssue: mocks.resolveProjectReposForIssue,
  defaultBranchForRepo: (project: { workspace?: { default_branch?: string } } | null) =>
    project?.workspace?.default_branch ?? 'main',
}));
vi.mock('../../../../src/lib/projects.js', () => ({ getProjectSync: mocks.getProjectSync }));
vi.mock('../../../../src/lib/overdeck/pr-listing.js', () => ({
  peekRepoPullRequests: mocks.peekRepoPullRequests,
  readRepoPullRequests: mocks.readRepoPullRequests,
  readEveryOpenPullRequest: mocks.readEveryOpenPullRequest,
}));
vi.mock('../../../../src/lib/overdeck/gitlab-mr-listing.js', () => ({
  peekRepoMergeRequests: mocks.peekRepoMergeRequests,
  readRepoMergeRequests: mocks.readRepoMergeRequests,
}));
vi.mock('../../../../src/lib/overdeck/gitlab-mr-rows.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../src/lib/overdeck/gitlab-mr-rows.js')>()),
  defaultGlabMrListingApi: mocks.glabApi,
}));
vi.mock('../../../../src/lib/forge.js', () => ({
  getForgeAdapter: () => ({ findMergedArtifact: mocks.findMergedArtifact }),
}));

import {
  judgeMergeLanding,
  orderIssueStateOf,
  peekMergeLanding,
  readMergeLanding,
  resetMergeLandingMemoForTests,
  type MergeLandingTarget,
  type PrFact,
} from '../../../../src/lib/orders/merge-landing.js';

const TARGET: MergeLandingTarget = {
  repoPath: '/repos/pan', forge: 'github', sourceBranch: 'feature/pan-1', defaultBranch: 'main', repository: 'o/pan',
};

function fact(number: number, extra: Partial<PrFact> = {}): PrFact {
  return { number, branch: 'feature/pan-1', base: 'main', title: 'change', open: false, merged: false, ...extra };
}

const MERGED = fact(5, { merged: true });

function ghRow(number: number, headRefName: string, extra: Record<string, unknown> = {}) {
  return { number, headRefName, baseRefName: 'main', state: 'OPEN', mergedAt: null, title: 'change', ...extra };
}

const GH_MERGED = ghRow(5, 'feature/pan-1', { state: 'MERGED', mergedAt: '2026-12-24T14:40:31Z' });

function useRepo(extra: Record<string, unknown> = {}, project: Record<string, unknown> = { github_repo: 'o/pan' }): void {
  mocks.resolveProjectReposForIssue.mockReturnValue([{
    projectKey: 'pan', repoPath: '/repos/pan', forge: 'github', sourceBranch: 'feature/pan-1', ...extra,
  }]);
  mocks.getProjectSync.mockReturnValue(project);
}

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  resetMergeLandingMemoForTests();
  useRepo();
  mocks.findMergedArtifact.mockResolvedValue({ id: '5', isCrossRepository: false });
  mocks.readEveryOpenPullRequest.mockResolvedValue([]);
  mocks.readRepoPullRequests.mockResolvedValue([]);
  mocks.readRepoMergeRequests.mockResolvedValue([]);
  mocks.peekRepoPullRequests.mockReturnValue(null);
  mocks.peekRepoMergeRequests.mockReturnValue(null);
  mocks.glabApi.mockResolvedValue([]);
});

describe('judgeMergeLanding', () => {
  it('returns merged for the source branch merged into the default branch with nothing else open', () => {
    expect(judgeMergeLanding('PAN-1', TARGET, [MERGED])).toEqual({ state: 'merged', number: 5 });
  });

  it('returns not-merged for a merge into another branch', () => {
    expect(judgeMergeLanding('PAN-1', TARGET, [fact(5, { merged: true, base: 'release' })]))
      .toEqual({ state: 'not-merged', sourceBranch: 'feature/pan-1', defaultBranch: 'main' });
  });

  it('returns not-merged for a merge from a branch that is not the source branch', () => {
    expect(judgeMergeLanding('PAN-1', TARGET, [fact(5, { merged: true, branch: 'docs/pan-1' })]).state).toBe('not-merged');
  });

  it('returns open-pr with both numbers when a follow-up branch of the issue is open', () => {
    expect(judgeMergeLanding('PAN-1', TARGET, [MERGED, fact(9, { open: true, branch: 'feature/pan-1-next' })]))
      .toEqual({ state: 'open-pr', number: 9, mergedNumber: 5 });
  });

  it('counts an open pull request titled for the issue on an unrelated branch', () => {
    expect(judgeMergeLanding('PAN-1', TARGET, [MERGED, fact(9, { open: true, branch: 'fix/typo', title: 'PAN-1: more' })]))
      .toEqual({ state: 'open-pr', number: 9, mergedNumber: 5 });
  });

  it('never counts a pull request of PAN-10 for PAN-1', () => {
    const other = fact(9, { open: true, branch: 'feature/pan-10', title: 'PAN-10: more' });
    expect(judgeMergeLanding('PAN-1', TARGET, [MERGED, other])).toEqual({ state: 'merged', number: 5 });
  });
});

describe('orderIssueStateOf', () => {
  it('marks parked, epic and closed-out from the labels and title, and leaves false flags out', () => {
    expect(orderIssueStateOf({ issue: 'PAN-1', open: true, labels: ['Parked', 'Closed-Out'], parkedListed: false, title: '[EPIC] x' }))
      .toEqual({ issue: 'PAN-1', open: true, parked: true, epic: true, closedOut: true });
    expect(orderIssueStateOf({ issue: 'PAN-2', open: false, labels: [], parkedListed: false, title: 'x' }))
      .toEqual({ issue: 'PAN-2', open: false, parked: false });
  });
});

describe('readMergeLanding', () => {
  it('reads the merge by branch, then the open pull requests, and returns merged', async () => {
    await expect(readMergeLanding('PAN-1')).resolves.toEqual({ state: 'merged', number: 5 });
    expect(mocks.findMergedArtifact).toHaveBeenCalledWith({
      sourceBranch: 'feature/pan-1', targetBranch: 'main', cwd: '/repos/pan', repository: 'o/pan',
    });
    expect(mocks.findMergedArtifact.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.readEveryOpenPullRequest.mock.invocationCallOrder[0]!);
  });

  it('ignores a merged pull request from a fork', async () => {
    mocks.findMergedArtifact.mockResolvedValue({ id: '5', isCrossRepository: true });
    await expect(readMergeLanding('PAN-1')).resolves.toMatchObject({ state: 'not-merged' });
  });

  it('returns null for a polyrepo project', async () => {
    useRepo({}, { workspace: { type: 'polyrepo' } });
    await expect(readMergeLanding('PAN-1')).resolves.toBeNull();
    expect(mocks.findMergedArtifact).not.toHaveBeenCalled();
  });

  it('returns null for a spanning issue', async () => {
    mocks.resolveProjectReposForIssue.mockReturnValue([
      { projectKey: 'pan', repoPath: '/a', forge: 'github', sourceBranch: 'feature/pan-1', layout: 'members' },
      { projectKey: 'lib', repoPath: '/b', forge: 'github', sourceBranch: 'feature/pan-1', layout: 'members' },
    ]);
    await expect(readMergeLanding('PAN-1')).resolves.toBeNull();
    expect(mocks.findMergedArtifact).not.toHaveBeenCalled();
  });

  it('finds a matching open pull request behind 100 others', async () => {
    const others = Array.from({ length: 100 }, (_, i) => ghRow(100 + i, `feature/other-${i}`));
    mocks.readEveryOpenPullRequest.mockResolvedValue([...others, ghRow(9, 'feature/pan-1-next')]);
    await expect(readMergeLanding('PAN-1')).resolves.toEqual({ state: 'open-pr', number: 9, mergedNumber: 5 });
  });

  it('finds a GitLab merge request opened after the cached listing settled', async () => {
    useRepo({ forge: 'gitlab' }, { gitlab_repo: 'g/pan' });
    mocks.peekRepoMergeRequests.mockReturnValue([]);
    mocks.glabApi.mockResolvedValue([{
      iid: 9, state: 'opened', source_branch: 'feature/pan-1-next', target_branch: 'main',
      source_project_id: 1, target_project_id: 1, title: 'more',
    }]);
    await expect(readMergeLanding('PAN-1')).resolves.toEqual({ state: 'open-pr', number: 9, mergedNumber: 5 });
    expect(mocks.glabApi).toHaveBeenCalledWith('/repos/pan', expect.stringContaining('state=opened'));
  });

  it('returns unreadable when the merged read throws', async () => {
    mocks.findMergedArtifact.mockRejectedValue(new Error('gh: HTTP 504\nmore'));
    await expect(readMergeLanding('PAN-1')).resolves.toEqual({ state: 'unreadable', reason: 'gh: HTTP 504' });
  });

  it('returns unreadable when the open read throws, although the merge was found', async () => {
    mocks.readEveryOpenPullRequest.mockRejectedValue(new Error('rate limited'));
    await expect(readMergeLanding('PAN-1')).resolves.toEqual({ state: 'unreadable', reason: 'rate limited' });
  });

  it('takes its forge readers from deps', async () => {
    await expect(readMergeLanding('PAN-1', { findMerged: async () => null, readOpen: async () => [] }))
      .resolves.toMatchObject({ state: 'not-merged' });
    expect(mocks.findMergedArtifact).not.toHaveBeenCalled();
  });
});

describe('peekMergeLanding', () => {
  it('returns null on a cold listing, starts one read, and answers once it settled', async () => {
    let settle!: (rows: unknown[]) => void;
    const read = new Promise<unknown[]>((resolve) => { settle = resolve; });
    mocks.readRepoPullRequests.mockImplementation(() => read);

    expect(peekMergeLanding('PAN-1')).toBeNull();
    expect(mocks.readRepoPullRequests).toHaveBeenCalledTimes(1);

    mocks.peekRepoPullRequests.mockReturnValue([GH_MERGED]);
    settle([GH_MERGED]);
    await read;

    expect(peekMergeLanding('PAN-1')).toEqual({ state: 'merged', number: 5 });
    expect(mocks.readRepoPullRequests).toHaveBeenCalledTimes(1);
  });

  it('starts no read when a listing has settled', () => {
    mocks.peekRepoPullRequests.mockReturnValue([GH_MERGED]);
    expect(peekMergeLanding('PAN-1')).toEqual({ state: 'merged', number: 5 });
    expect(mocks.readRepoPullRequests).not.toHaveBeenCalled();
  });

  it('swallows a failed background read', async () => {
    mocks.readRepoPullRequests.mockRejectedValue(new Error('down'));
    expect(peekMergeLanding('PAN-1')).toBeNull();
    await Promise.resolve();
  });

  it('reads a GitLab listing for a GitLab repository', () => {
    useRepo({ forge: 'gitlab' }, { gitlab_repo: 'g/pan' });
    mocks.peekRepoMergeRequests.mockReturnValue([
      { iid: 5, state: 'merged', source_branch: 'feature/pan-1', target_branch: 'main' },
    ]);
    expect(peekMergeLanding('PAN-1')).toEqual({ state: 'merged', number: 5 });
  });

  it('returns null when the listing holds 100 open rows, since it is capped there', () => {
    const others = Array.from({ length: 100 }, (_, i) => ghRow(100 + i, `feature/other-${i}`));
    mocks.peekRepoPullRequests.mockReturnValue([GH_MERGED, ...others]);
    expect(peekMergeLanding('PAN-1')).toBeNull();
  });

  it('keeps a proven merge after it leaves the listing, but an open pull request wins', () => {
    mocks.peekRepoPullRequests.mockReturnValue([GH_MERGED]);
    peekMergeLanding('PAN-1');

    mocks.peekRepoPullRequests.mockReturnValue([]);
    expect(peekMergeLanding('PAN-1')).toEqual({ state: 'merged' });

    mocks.peekRepoPullRequests.mockReturnValue([ghRow(9, 'feature/pan-1-next')]);
    expect(peekMergeLanding('PAN-1')).toEqual({ state: 'open-pr', number: 9 });
  });

  it('forgets a proven merge when the default branch changes', async () => {
    await readMergeLanding('PAN-1');
    useRepo({}, { github_repo: 'o/pan', workspace: { default_branch: 'trunk' } });
    mocks.peekRepoPullRequests.mockReturnValue([]);
    expect(peekMergeLanding('PAN-1')).toMatchObject({ state: 'not-merged', defaultBranch: 'trunk' });
  });

  it('returns null when the repositories cannot be resolved', () => {
    mocks.resolveProjectReposForIssue.mockImplementation(() => { throw new Error('incomplete membership'); });
    expect(peekMergeLanding('PAN-1')).toBeNull();
  });
});
