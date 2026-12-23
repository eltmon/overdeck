import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  appCoversRepoMock,
  execMock,
  getPullRequestStateMock,
  isGitHubAppConfiguredMock,
  listPullRequestsForHeadMock,
  runGhMock,
} = vi.hoisted(() => ({
  appCoversRepoMock: vi.fn<(owner: string, repo: string) => Promise<boolean | undefined>>(),
  execMock: vi.fn<[string, any?], Promise<{ stdout: string; stderr: string }>>(),
  getPullRequestStateMock: vi.fn(),
  isGitHubAppConfiguredMock: vi.fn(),
  listPullRequestsForHeadMock: vi.fn(),
  runGhMock: vi.fn<(args: string[], options?: Record<string, unknown>) => Promise<{ stdout: string }>>(),
}));

vi.mock('child_process', () => {
  const kCustom = Symbol.for('nodejs.util.promisify.custom');

  function exec(cmd: string, optionsOrCb: any, maybeCallback?: any) {
    const callback = typeof optionsOrCb === 'function' ? optionsOrCb : maybeCallback;
    execMock(cmd, typeof optionsOrCb === 'object' ? optionsOrCb : undefined)
      .then(({ stdout, stderr }) => callback(null, stdout, stderr))
      .catch((err: any) => callback(err, err.stdout || '', err.stderr || ''));
  }

  (exec as any)[kCustom] = execMock;
  return { exec };
});

// PAN-6698: gh goes through the metered door; glab stays on the child_process mock above.
vi.mock('../../../src/lib/github-quota/run-gh.js', () => ({ runGh: runGhMock }));

vi.mock('../../../src/lib/github-app-installations.js', () => ({
  // PAN-5153: coverage follows isGitHubAppConfigured() unless a test overrides it.
  appCoversRepo: async (owner: string, repo: string) => (await appCoversRepoMock(owner, repo)) ?? isGitHubAppConfiguredMock(),
}));

vi.mock('../../../src/lib/github-app.js', () => ({
  getPullRequestState: getPullRequestStateMock,
  isGitHubAppConfigured: isGitHubAppConfiguredMock,
  listPullRequestsForHead: listPullRequestsForHeadMock,
  mergePullRequestWithApp: vi.fn(),
  parsePullRequestRef: vi.fn(),
}));

import { getForgeAdapter } from '../../../src/lib/forge.js';

const currentHead = 'current-head-sha';

describe('findMergedArtifact', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    isGitHubAppConfiguredMock.mockReturnValue(false);
    listPullRequestsForHeadMock.mockResolvedValue([]);
  });

  it('returns a merged GitHub artifact through the GitHub App', async () => {
    isGitHubAppConfiguredMock.mockReturnValue(true);
    listPullRequestsForHeadMock.mockResolvedValue([
      {
        number: 42,
        state: 'closed',
        merged: true,
        mergedAt: '2026-07-25T12:00:00Z',
        mergeCommit: 'abc123',
        url: 'https://github.com/org/repo/pull/42',
      },
    ]);

    const result = await getForgeAdapter('github').findMergedArtifact({
      sourceBranch: 'feature/pan-2467',
      repository: 'org/repo',
      cwd: '/tmp/repo',
    });

    expect(listPullRequestsForHeadMock).toHaveBeenCalledWith('org', 'repo', 'feature/pan-2467', 'all');
    expect(result).toEqual({
      forge: 'github',
      created: false,
      url: 'https://github.com/org/repo/pull/42',
      id: '42',
      // PAN-5964: the REST list filters by owner:branch, so never a fork.
      mergeCommitOid: 'abc123',
      isCrossRepository: false,
      mergedAt: '2026-07-25T12:00:00Z',
    });
  });

  it('validates an exact GitHub App artifact against the current target and source head', async () => {
    isGitHubAppConfiguredMock.mockReturnValue(true);
    getPullRequestStateMock.mockResolvedValue({
      owner: 'org',
      repo: 'repo',
      number: 42,
      url: 'https://github.com/org/repo/pull/42',
      state: 'CLOSED',
      merged: true,
      mergeable: true,
      mergeableState: 'clean',
      draft: false,
      headSha: currentHead,
      baseBranch: 'main',
      checksPending: false,
      checksFailed: false,
      mergedAt: '2026-07-25T12:00:00Z',
    });

    const result = await getForgeAdapter('github').findMergedArtifact({
      sourceBranch: 'feature/pan-2467',
      targetBranch: 'main',
      headSha: currentHead,
      artifactId: '42',
      repository: 'org/repo',
      cwd: '/tmp/repo',
    });

    expect(getPullRequestStateMock).toHaveBeenCalledWith('org', 'repo', 42);
    expect(listPullRequestsForHeadMock).not.toHaveBeenCalled();
    expect(result?.id).toBe('42');
    expect(result?.mergedAt).toBe('2026-07-25T12:00:00Z');
  });

  it('rejects an exact GitHub App artifact from an earlier source head', async () => {
    isGitHubAppConfiguredMock.mockReturnValue(true);
    getPullRequestStateMock.mockResolvedValue({
      owner: 'org', repo: 'repo', number: 42, state: 'CLOSED', merged: true,
      mergeable: true, mergeableState: 'clean', draft: false,
      headSha: 'old-head-sha', baseBranch: 'main', checksPending: false, checksFailed: false,
    });

    await expect(getForgeAdapter('github').findMergedArtifact({
      sourceBranch: 'feature/pan-2467',
      targetBranch: 'main',
      headSha: currentHead,
      artifactId: '42',
      repository: 'org/repo',
    })).resolves.toBeNull();
  });

  it('returns null for an open GitHub artifact through the GitHub App', async () => {
    isGitHubAppConfiguredMock.mockReturnValue(true);
    listPullRequestsForHeadMock.mockResolvedValue([
      {
        number: 42,
        state: 'open',
        merged: false,
        mergedAt: null,
        mergeCommit: 'temporary-test-merge-sha',
        url: 'https://github.com/org/repo/pull/42',
      },
    ]);

    await expect(getForgeAdapter('github').findMergedArtifact({
      sourceBranch: 'feature/pan-2467',
      repository: 'org/repo',
      cwd: '/tmp/repo',
    })).resolves.toBeNull();
  });

  it('returns a merged GitHub artifact through the gh fallback', async () => {
    runGhMock.mockResolvedValueOnce({
      stdout: JSON.stringify([{
        url: 'https://github.com/org/repo/pull/42',
        number: 42,
        mergedAt: '2026-07-25T12:00:00Z',
        headRefOid: currentHead,
        baseRefName: 'main',
        headRefName: 'feature/pan-2467',
        mergeCommit: { oid: 'merge-commit-sha' },
        isCrossRepository: false,
      }]),
    });

    const result = await getForgeAdapter('github').findMergedArtifact({
      sourceBranch: 'feature/pan-2467',
      targetBranch: 'main',
      headSha: currentHead,
      repository: 'org/repo',
      cwd: '/tmp/repo',
    });

    expect(runGhMock).toHaveBeenCalledWith(
      ['pr', 'list', '--state', 'merged', '--head', 'feature/pan-2467', '--repo', 'org/repo', '--json', 'url,number,mergedAt,headRefOid,baseRefName,headRefName,mergeCommit,isCrossRepository'],
      { caller: 'merge', cwd: '/tmp/repo', timeout: 30000 },
    );
    expect(result).toEqual({
      forge: 'github',
      created: false,
      url: 'https://github.com/org/repo/pull/42',
      id: '42',
      // PAN-5964: the facts DoD row 4 and the reaper's mergedIntoTargetRefusal check.
      headSha: currentHead,
      baseRefName: 'main',
      mergeCommitOid: 'merge-commit-sha',
      isCrossRepository: false,
      mergedAt: '2026-07-25T12:00:00Z',
    });
  });

  it('skips a fork PR that shares the branch name in the gh fallback (PAN-5964)', async () => {
    runGhMock.mockResolvedValueOnce({
      stdout: JSON.stringify([
        {
          url: 'https://github.com/org/repo/pull/43', number: 43, mergedAt: '2026-07-26T12:00:00Z',
          headRefOid: 'fork-head', baseRefName: 'main', headRefName: 'feature/pan-2467',
          mergeCommit: { oid: 'fork-merge' }, isCrossRepository: true,
        },
        {
          url: 'https://github.com/org/repo/pull/42', number: 42, mergedAt: '2026-07-25T12:00:00Z',
          headRefOid: currentHead, baseRefName: 'main', headRefName: 'feature/pan-2467',
          mergeCommit: { oid: 'merge-commit-sha' }, isCrossRepository: false,
        },
      ]),
    });

    const result = await getForgeAdapter('github').findMergedArtifact({
      sourceBranch: 'feature/pan-2467',
      targetBranch: 'main',
      cwd: '/tmp/repo',
    });

    expect(result).toEqual(expect.objectContaining({ id: '42', headSha: currentHead, isCrossRepository: false }));
  });

  it('does not accept an old merged GitHub PR when the current cycle is still open', async () => {
    runGhMock.mockResolvedValueOnce({
      stdout: JSON.stringify([
        {
          url: 'https://github.com/org/repo/pull/41', number: 41,
          mergedAt: '2026-07-20T12:00:00Z', headRefOid: 'old-head-sha',
          baseRefName: 'main', headRefName: 'feature/pan-2467',
        },
      ]),
    });

    await expect(getForgeAdapter('github').findMergedArtifact({
      sourceBranch: 'feature/pan-2467',
      targetBranch: 'main',
      headSha: currentHead,
      repository: 'org/repo',
      cwd: '/tmp/repo',
    })).resolves.toBeNull();
  });

  it('returns the merged GitLab artifact and ignores open artifacts', async () => {
    execMock.mockResolvedValueOnce({
      stdout: JSON.stringify([
        {
          iid: 71, web_url: 'https://gitlab.com/org/repo/-/merge_requests/71', state: 'opened',
          source_branch: 'feature/min-857', target_branch: 'main', sha: currentHead,
        },
        {
          iid: 70, web_url: 'https://gitlab.com/org/repo/-/merge_requests/70', state: 'merged',
          source_branch: 'feature/min-857', target_branch: 'main', sha: currentHead,
        },
      ]),
      stderr: '',
    });

    const result = await getForgeAdapter('gitlab').findMergedArtifact({
      sourceBranch: 'feature/min-857',
      targetBranch: 'main',
      headSha: currentHead,
      repository: 'org/repo',
      cwd: '/tmp/repo',
    });

    expect(execMock).toHaveBeenCalledWith(
      'glab mr list --source-branch feature/min-857 --repo org/repo --all --output json',
      expect.objectContaining({ cwd: '/tmp/repo' }),
    );
    expect(result).toEqual({
      forge: 'gitlab',
      created: false,
      url: 'https://gitlab.com/org/repo/-/merge_requests/70',
      id: '70',
      headSha: currentHead,
      baseRefName: 'main',
    });
  });

  it('reports the merged GitLab MR\'s base, merge commit and fork flag (PAN-5990)', async () => {
    execMock.mockResolvedValueOnce({
      stdout: JSON.stringify([{
        iid: 70, web_url: 'https://gitlab.com/org/repo/-/merge_requests/70', state: 'merged',
        source_branch: 'feature/min-857', target_branch: 'main', sha: currentHead,
        merge_commit_sha: 'merge-sha', squash_commit_sha: 'squash-sha',
        source_project_id: 7, target_project_id: 7, merged_at: '2026-07-25T12:00:00Z',
      }]),
      stderr: '',
    });

    const result = await getForgeAdapter('gitlab').findMergedArtifact({
      sourceBranch: 'feature/min-857', targetBranch: 'main', repository: 'org/repo', cwd: '/tmp/repo',
    });

    expect(result).toMatchObject({ baseRefName: 'main', mergeCommitOid: 'merge-sha', isCrossRepository: false, mergedAt: '2026-07-25T12:00:00Z' });
  });

  it('takes the squash commit as the merge commit of a fast-forward squash MR (PAN-5990)', async () => {
    execMock.mockResolvedValueOnce({
      stdout: JSON.stringify([{
        iid: 70, state: 'merged', source_branch: 'feature/min-857', target_branch: 'main', sha: currentHead,
        merge_commit_sha: null, squash_commit_sha: 'squash-sha', source_project_id: 7, target_project_id: 7,
      }]),
      stderr: '',
    });

    const result = await getForgeAdapter('gitlab').findMergedArtifact({ sourceBranch: 'feature/min-857', cwd: '/tmp/repo' });

    expect(result?.mergeCommitOid).toBe('squash-sha');
  });

  it('skips a listed merged MR from a fork, as with GitHub PRs (PAN-5990)', async () => {
    execMock.mockResolvedValueOnce({
      stdout: JSON.stringify([
        {
          iid: 72, state: 'merged', source_branch: 'feature/min-857', target_branch: 'main', sha: 'fork-head',
          merge_commit_sha: 'fork-merge', source_project_id: 99, target_project_id: 7,
        },
        {
          iid: 70, state: 'merged', source_branch: 'feature/min-857', target_branch: 'main', sha: currentHead,
          merge_commit_sha: 'merge-sha', source_project_id: 7, target_project_id: 7,
        },
      ]),
      stderr: '',
    });

    const result = await getForgeAdapter('gitlab').findMergedArtifact({ sourceBranch: 'feature/min-857', cwd: '/tmp/repo' });

    expect(result).toMatchObject({ id: '70', headSha: currentHead, isCrossRepository: false });
  });

  it('reports an MR without project ids as not saying whether it is a fork (PAN-5990)', async () => {
    execMock.mockResolvedValueOnce({
      stdout: JSON.stringify([{ iid: 70, state: 'merged', source_branch: 'feature/min-857', target_branch: 'main', sha: currentHead }]),
      stderr: '',
    });

    const result = await getForgeAdapter('gitlab').findMergedArtifact({ sourceBranch: 'feature/min-857', cwd: '/tmp/repo' });

    expect(result?.isCrossRepository).toBeUndefined();
    expect(result?.mergeCommitOid).toBeUndefined();
  });

  it('does not accept an old merged GitLab MR when the current cycle is still open', async () => {
    execMock.mockResolvedValueOnce({
      stdout: JSON.stringify([
        {
          iid: 70, web_url: 'https://gitlab.com/org/repo/-/merge_requests/70', state: 'merged',
          source_branch: 'feature/min-857', target_branch: 'main', sha: 'old-head-sha',
        },
        {
          iid: 71, web_url: 'https://gitlab.com/org/repo/-/merge_requests/71', state: 'opened',
          source_branch: 'feature/min-857', target_branch: 'main', sha: currentHead,
        },
      ]),
      stderr: '',
    });

    await expect(getForgeAdapter('gitlab').findMergedArtifact({
      sourceBranch: 'feature/min-857',
      targetBranch: 'main',
      headSha: currentHead,
      repository: 'org/repo',
      cwd: '/tmp/repo',
    })).resolves.toBeNull();
  });

  it('validates an exact GitLab artifact against the source branch, target, and head', async () => {
    execMock.mockResolvedValueOnce({
      stdout: JSON.stringify({
        iid: 71, web_url: 'https://gitlab.com/org/repo/-/merge_requests/71', state: 'merged',
        source_branch: 'feature/min-857', target_branch: 'main', sha: currentHead,
      }),
      stderr: '',
    });

    const result = await getForgeAdapter('gitlab').findMergedArtifact({
      sourceBranch: 'feature/min-857',
      targetBranch: 'main',
      headSha: currentHead,
      artifactUrl: 'https://gitlab.com/org/repo/-/merge_requests/71',
      artifactId: '71',
      repository: 'org/repo',
      cwd: '/tmp/repo',
    });

    expect(execMock).toHaveBeenCalledWith(
      'glab mr view 71 --repo org/repo --output json',
      expect.objectContaining({ cwd: '/tmp/repo' }),
    );
    expect(result?.id).toBe('71');
  });

  it('parses a URL-only GitLab artifact before calling glab mr view', async () => {
    execMock.mockResolvedValueOnce({
      stdout: JSON.stringify({
        iid: 71, web_url: 'https://gitlab.com/org/repo/-/merge_requests/71', state: 'merged',
        source_branch: 'feature/min-857', target_branch: 'main', sha: currentHead,
      }),
      stderr: '',
    });

    const result = await getForgeAdapter('gitlab').findMergedArtifact({
      sourceBranch: 'feature/min-857',
      targetBranch: 'main',
      headSha: currentHead,
      artifactUrl: 'https://gitlab.com/org/repo/-/merge_requests/71',
      repository: 'org/repo',
      cwd: '/tmp/repo',
    });

    expect(execMock).toHaveBeenCalledWith(
      'glab mr view 71 --repo org/repo --output json',
      expect.objectContaining({ cwd: '/tmp/repo', timeout: 30000 }),
    );
    expect(result?.id).toBe('71');
  });

  it.each(['opened', 'closed'])('returns null for a GitLab artifact with state %s', async (state) => {
    execMock.mockResolvedValueOnce({
      stdout: JSON.stringify([{
        iid: 71, web_url: 'https://gitlab.com/org/repo/-/merge_requests/71', state,
      }]),
      stderr: '',
    });

    await expect(getForgeAdapter('gitlab').findMergedArtifact({
      sourceBranch: 'feature/min-857',
      repository: 'org/repo',
      cwd: '/tmp/repo',
    })).resolves.toBeNull();
  });

  it('propagates GitHub CLI failures', async () => {
    runGhMock.mockRejectedValueOnce(new Error('gh authentication failed'));

    await expect(getForgeAdapter('github').findMergedArtifact({
      sourceBranch: 'feature/pan-2467',
      repository: 'org/repo',
      cwd: '/tmp/repo',
    })).rejects.toThrow('gh authentication failed');
  });

  it('propagates GitLab CLI failures', async () => {
    execMock.mockRejectedValueOnce(new Error('glab network unavailable'));

    await expect(getForgeAdapter('gitlab').findMergedArtifact({
      sourceBranch: 'feature/min-857',
      repository: 'org/repo',
      cwd: '/tmp/repo',
    })).rejects.toThrow('glab network unavailable');
  });

  it('returns null when no merged artifact exists', async () => {
    runGhMock.mockResolvedValueOnce({ stdout: '[]' });

    await expect(getForgeAdapter('github').findMergedArtifact({
      sourceBranch: 'feature/pan-2467',
      repository: 'org/repo',
      cwd: '/tmp/repo',
    })).resolves.toBeNull();
  });
});
