import { beforeEach, describe, expect, it, vi } from 'vitest';

const { appCoversRepoMock, runGhMock, isGitHubAppConfiguredMock, listPullRequestsForHeadMock } = vi.hoisted(() => ({
  appCoversRepoMock: vi.fn<(owner: string, repo: string) => Promise<boolean | undefined>>(),
  runGhMock: vi.fn<(args: string[], opts?: { timeout?: number }) => Promise<{ stdout: string }>>(),
  isGitHubAppConfiguredMock: vi.fn(),
  listPullRequestsForHeadMock: vi.fn(),
}));

// PAN-6442: gh reads go through the metered runGh door.
vi.mock('../../../src/lib/github-quota/run-gh.js', () => ({ runGh: runGhMock }));

vi.mock('../../../src/lib/github-app-installations.js', () => ({
  // PAN-5153: coverage follows isGitHubAppConfigured() unless a test overrides it.
  appCoversRepo: async (owner: string, repo: string) => (await appCoversRepoMock(owner, repo)) ?? isGitHubAppConfiguredMock(),
}));

vi.mock('../../../src/lib/github-app.js', () => ({
  isGitHubAppConfigured: isGitHubAppConfiguredMock,
  listPullRequestsForHead: listPullRequestsForHeadMock,
}));

import { lookupPullRequestForBranch } from '../../../src/lib/github-pr-lookup.js';

const closed3670 = {
  number: 3670,
  state: 'closed' as const,
  merged: false,
  mergedAt: null,
  mergeCommit: null,
  updatedAt: '2026-09-26T00:00:00Z',
};
const open4251 = {
  number: 4251,
  state: 'open' as const,
  merged: false,
  mergedAt: null,
  mergeCommit: null,
  updatedAt: '2026-09-20T00:00:00Z',
};

describe('lookupPullRequestForBranch (PAN-4263)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    appCoversRepoMock.mockReset();
  });

  it('lists through gh with --repo on a repository the App does not cover (PAN-5153)', async () => {
    isGitHubAppConfiguredMock.mockReturnValue(true);
    appCoversRepoMock.mockResolvedValue(false);
    runGhMock.mockResolvedValue({
      stdout: JSON.stringify([{ number: 7, state: 'OPEN', mergedAt: null, updatedAt: '2026-11-11T00:00:00Z', isCrossRepository: false }]),
    });

    await expect(lookupPullRequestForBranch('o', 'r', 'feature/x'))
      .resolves.toEqual({ number: 7, state: 'OPEN', mergedAt: null });
    expect(appCoversRepoMock).toHaveBeenCalledWith('o', 'r');
    // PAN-6442: lists branch PRs through runGh with the same arguments.
    expect(runGhMock).toHaveBeenCalledTimes(1);
    expect(runGhMock).toHaveBeenCalledWith(
      ['pr', 'list', '--repo', 'o/r', '--head', 'feature/x', '--state', 'all', '--json', 'number,state,mergedAt,updatedAt,headRefOid,isCrossRepository', '--limit', '100'],
      { fallbackCaller: 'pr-facts', timeout: 15_000 },
    );
    expect(listPullRequestsForHeadMock).not.toHaveBeenCalled();
  });

  it('lists through the App and runs no gh command on a covered repository (PAN-5153)', async () => {
    appCoversRepoMock.mockResolvedValue(true);
    listPullRequestsForHeadMock.mockResolvedValue([open4251]);

    await expect(lookupPullRequestForBranch('o', 'r', 'feature/x'))
      .resolves.toEqual({ number: 4251, state: 'OPEN', mergedAt: null });
    expect(listPullRequestsForHeadMock).toHaveBeenCalledWith('o', 'r', 'feature/x', 'all');
    expect(runGhMock).not.toHaveBeenCalled();
  });

  it('returns the open PR on the App path when a newer closed PR is listed first', async () => {
    isGitHubAppConfiguredMock.mockReturnValue(true);
    listPullRequestsForHeadMock.mockResolvedValue([closed3670, open4251]);

    await expect(lookupPullRequestForBranch('eltmon', 'overdeck', 'feature/pan-3668'))
      .resolves.toEqual({ number: 4251, state: 'OPEN', mergedAt: null });
  });

  it('returns the open PR on the gh path when a newer closed PR is listed first', async () => {
    isGitHubAppConfiguredMock.mockReturnValue(false);
    runGhMock.mockResolvedValue({
      stdout: JSON.stringify([
        { number: 3670, state: 'CLOSED', mergedAt: null, updatedAt: '2026-09-26T00:00:00Z', isCrossRepository: false },
        { number: 4251, state: 'OPEN', mergedAt: null, updatedAt: '2026-09-20T00:00:00Z', isCrossRepository: false },
      ]),
    });

    await expect(lookupPullRequestForBranch('eltmon', 'overdeck', 'feature/pan-3668'))
      .resolves.toEqual({ number: 4251, state: 'OPEN', mergedAt: null });
    expect(runGhMock).toHaveBeenCalledWith(
      expect.arrayContaining(['--json', 'number,state,mergedAt,updatedAt,headRefOid,isCrossRepository', '--limit', '100']),
      expect.anything(),
    );
  });

  it('never answers with a fork PR on the same branch name (PAN-6285)', async () => {
    runGhMock.mockResolvedValue({
      stdout: JSON.stringify([
        { number: 9001, state: 'OPEN', mergedAt: null, updatedAt: '2026-12-20T00:00:00Z', isCrossRepository: true },
        { number: 3900, state: 'MERGED', mergedAt: '2026-09-25T00:00:00Z', updatedAt: '2026-09-25T00:00:00Z', isCrossRepository: false },
      ]),
    });
    await expect(lookupPullRequestForBranch('o', 'r', 'feature/x')).resolves.toMatchObject({ number: 3900, state: 'MERGED' });
  });

  it('reports MERGED for a merged-only branch', async () => {
    isGitHubAppConfiguredMock.mockReturnValue(false);
    runGhMock.mockResolvedValue({
      stdout: JSON.stringify([
        { number: 3670, state: 'CLOSED', mergedAt: null, updatedAt: '2026-09-26T00:00:00Z', isCrossRepository: false },
        { number: 3900, state: 'MERGED', mergedAt: '2026-09-25T00:00:00Z', updatedAt: '2026-09-25T00:00:00Z', isCrossRepository: false },
      ]),
    });

    await expect(lookupPullRequestForBranch('eltmon', 'overdeck', 'feature/pan-3668'))
      .resolves.toEqual({ number: 3900, state: 'MERGED', mergedAt: '2026-09-25T00:00:00Z' });
  });

  it('returns null when gh lists no PRs', async () => {
    isGitHubAppConfiguredMock.mockReturnValue(false);
    runGhMock.mockResolvedValue({ stdout: '[]' });

    await expect(lookupPullRequestForBranch('eltmon', 'overdeck', 'feature/none')).resolves.toBeNull();
  });
});
