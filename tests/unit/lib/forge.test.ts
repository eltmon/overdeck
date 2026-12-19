import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
  appCoversRepoMock,
  execMock,
  getPullRequestStateMock,
  isGitHubAppConfiguredMock,
  listPullRequestsForHeadMock,
  mergePullRequestWithAppMock,
  parsePullRequestRefMock,
  runGhMock,
} = vi.hoisted(() => ({
  appCoversRepoMock: vi.fn<(owner: string, repo: string) => Promise<boolean | undefined>>(),
  execMock: vi.fn<[string, any?], Promise<{ stdout: string; stderr: string }>>(),
  getPullRequestStateMock: vi.fn(),
  isGitHubAppConfiguredMock: vi.fn(),
  listPullRequestsForHeadMock: vi.fn(),
  runGhMock: vi.fn<(args: string[], options?: Record<string, unknown>) => Promise<{ stdout: string }>>(),
  mergePullRequestWithAppMock: vi.fn(),
  parsePullRequestRefMock: vi.fn(),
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
  mergePullRequestWithApp: mergePullRequestWithAppMock,
  parsePullRequestRef: parsePullRequestRefMock,
}));

import { getForgeAdapter, GITHUB_MERGE_TIMEOUT_MS, parseArtifactRef } from '../../../src/lib/forge.js';
import { GitHubRateLimitedError } from '../../../src/lib/github-quota/pause-gate.js';

describe('parseArtifactRef', () => {
  it('parses GitHub pull request URLs', () => {
    expect(parseArtifactRef('https://github.com/eltmon/overdeck/pull/42')).toEqual({
      forge: 'github',
      number: 42,
    });
  });

  it('parses GitHub pull request URLs with trailing segments', () => {
    expect(parseArtifactRef('https://github.com/eltmon/overdeck/pull/42/files')).toEqual({
      forge: 'github',
      number: 42,
    });
  });

  it('parses GitLab merge request URLs', () => {
    expect(parseArtifactRef('https://gitlab.com/eltmon/mind-your-now/-/merge_requests/62')).toEqual({
      forge: 'gitlab',
      number: 62,
    });
  });

  it('parses self-hosted GitLab merge request URLs by path pattern', () => {
    expect(parseArtifactRef('https://git.example.com/g/r/-/merge_requests/5')).toEqual({
      forge: 'gitlab',
      number: 5,
    });
  });

  it('returns null for unrecognised URLs', () => {
    expect(parseArtifactRef('https://example.com/foo')).toBeNull();
  });

  it('returns null for undefined input', () => {
    expect(parseArtifactRef(undefined)).toBeNull();
  });
});

describe('forge adapters', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.useRealTimers();
    appCoversRepoMock.mockReset();
    isGitHubAppConfiguredMock.mockReturnValue(false);
    listPullRequestsForHeadMock.mockResolvedValue([]);
    parsePullRequestRefMock.mockReturnValue({ owner: 'org', repo: 'repo', number: 42 });
  });

  it('creates GitHub review artifacts using the configured target branch', async () => {
    runGhMock
      .mockRejectedValueOnce({ stderr: 'no pull requests found for branch "feature/pan-632"\n' })
      .mockResolvedValueOnce({ stdout: 'https://github.com/org/repo/pull/42\n' })
      .mockResolvedValueOnce({ stdout: '{"url":"https://github.com/org/repo/pull/42","number":42,"state":"OPEN"}' });

    const result = await getForgeAdapter('github').createReviewArtifact({
      title: 'PAN-632',
      body: 'Body',
      sourceBranch: 'feature/pan-632',
      targetBranch: 'release',
      cwd: '/tmp/repo',
    });

    // The body file is a temp path, so it is matched by shape; every other element is exact.
    expect(runGhMock).toHaveBeenCalledWith(
      ['pr', 'create', '--head', 'feature/pan-632', '--base', 'release', '--title', 'PAN-632', '--body-file', expect.stringMatching(/pan-gh-pr-body-\d+\.md$/)],
      { caller: 'merge', cwd: '/tmp/repo', timeout: 0 },
    );
    expect(result).toMatchObject({
      forge: 'github',
      created: true,
      url: 'https://github.com/org/repo/pull/42',
      id: '42',
    });
  });

  it('creates GitLab review artifacts using merge requests', async () => {
    execMock
      .mockResolvedValueOnce({ stdout: '[]', stderr: '' })
      .mockResolvedValueOnce({ stdout: 'https://gitlab.example.com/group/repo/-/merge_requests/7\n', stderr: '' })
      .mockResolvedValueOnce({ stdout: '[{"iid":7,"web_url":"https://gitlab.example.com/group/repo/-/merge_requests/7"}]', stderr: '' });

    const result = await getForgeAdapter('gitlab').createReviewArtifact({
      title: 'MIN-632',
      body: 'Body',
      sourceBranch: 'feature/min-632',
      targetBranch: 'qa',
      cwd: '/tmp/repo',
    });

    expect(execMock).toHaveBeenCalledWith(
      expect.stringContaining('glab mr create --source-branch feature/min-632 --target-branch qa'),
      expect.objectContaining({ cwd: '/tmp/repo' })
    );
    expect(execMock).toHaveBeenCalledWith(
      expect.stringContaining('glab mr list --source-branch feature/min-632 --output json'),
      expect.objectContaining({ cwd: '/tmp/repo' })
    );
    expect(result).toMatchObject({
      forge: 'gitlab',
      created: true,
      url: 'https://gitlab.example.com/group/repo/-/merge_requests/7',
      id: '7',
    });
  });

  it('reuses an existing GitLab merge request after a duplicate-create conflict', async () => {
    execMock
      .mockResolvedValueOnce({ stdout: '[]', stderr: '' })
      .mockRejectedValueOnce(new Error(
        '409 {message: [Another open merge request already exists for this source branch: !71]}',
      ))
      .mockResolvedValueOnce({
        stdout: '[{"iid":71,"web_url":"https://gitlab.com/eltmon/mind-your-now/-/merge_requests/71"}]',
        stderr: '',
      });

    const result = await getForgeAdapter('gitlab').createReviewArtifact({
      title: 'MIN-865',
      body: 'Body',
      sourceBranch: 'feature/min-865',
      targetBranch: 'main',
      cwd: '/tmp/repo',
    });

    expect(result).toEqual({
      forge: 'gitlab',
      created: false,
      url: 'https://gitlab.com/eltmon/mind-your-now/-/merge_requests/71',
      id: '71',
    });
    expect(execMock).toHaveBeenCalledTimes(3);
  });

  it('uses GitHub App REST to find an existing GitHub artifact when configured', async () => {
    isGitHubAppConfiguredMock.mockReturnValue(true);
    listPullRequestsForHeadMock.mockResolvedValue([
      {
        number: 42,
        state: 'open',
        merged: false,
        mergedAt: null,
        mergeCommit: null,
        url: 'https://github.com/org/repo/pull/42',
      },
    ]);

    const result = await getForgeAdapter('github').createReviewArtifact({
      title: 'PAN-632',
      body: 'Body',
      sourceBranch: 'feature/pan-632',
      targetBranch: 'main',
      repository: 'org/repo',
      cwd: '/tmp/repo',
    });

    expect(listPullRequestsForHeadMock).toHaveBeenCalledWith('org', 'repo', 'feature/pan-632', 'all');
    expect(runGhMock).not.toHaveBeenCalledWith(
      expect.arrayContaining(['pr', 'view', 'feature/pan-632']),
      expect.anything(),
    );
    expect(result).toMatchObject({
      forge: 'github',
      created: false,
      url: 'https://github.com/org/repo/pull/42',
      id: '42',
    });
  });

  it('returns the open PR on the App path when a newer closed PR is listed first (PAN-4263)', async () => {
    isGitHubAppConfiguredMock.mockReturnValue(true);
    listPullRequestsForHeadMock.mockResolvedValue([
      {
        number: 3670,
        state: 'closed',
        merged: false,
        mergedAt: null,
        mergeCommit: null,
        updatedAt: '2026-09-26T00:00:00Z',
        url: 'https://github.com/eltmon/overdeck/pull/3670',
      },
      {
        number: 4251,
        state: 'open',
        merged: false,
        mergedAt: null,
        mergeCommit: null,
        updatedAt: '2026-09-20T00:00:00Z',
        url: 'https://github.com/eltmon/overdeck/pull/4251',
      },
    ]);

    const result = await getForgeAdapter('github').discoverArtifact({
      sourceBranch: 'feature/pan-3668',
      repository: 'eltmon/overdeck',
    });

    expect(result).toMatchObject({ url: 'https://github.com/eltmon/overdeck/pull/4251', id: '4251' });
  });

  it('falls back to gh for existing GitHub artifact lookup when the App is not configured', async () => {
    runGhMock.mockResolvedValueOnce({
      stdout: '{"url":"https://github.com/org/repo/pull/42","number":42,"state":"OPEN"}',
    });

    const result = await getForgeAdapter('github').createReviewArtifact({
      title: 'PAN-632',
      body: 'Body',
      sourceBranch: 'feature/pan-632',
      targetBranch: 'main',
      repository: 'org/repo',
      cwd: '/tmp/repo',
    });

    expect(listPullRequestsForHeadMock).not.toHaveBeenCalled();
    expect(runGhMock).toHaveBeenCalledWith(
      ['pr', 'view', 'feature/pan-632', '--repo', 'org/repo', '--json', 'url,number,state'],
      { caller: 'merge', cwd: '/tmp/repo', timeout: 30000 },
    );
    expect(result).toMatchObject({
      forge: 'github',
      created: false,
      url: 'https://github.com/org/repo/pull/42',
      id: '42',
    });
  });

  describe('branch lookup: failure is not absence (PAN-4263)', () => {
    const RATE_LIMIT_PAUSE = {
      pool: 'user', bucket: 'graphql', kind: 'primary', caller: 'merge',
      since: '2026-12-19T10:00:00.000Z', until: '2026-12-19T10:10:00.000Z',
    } as const;
    const lookup = (forge: 'github' | 'gitlab') =>
      getForgeAdapter(forge).createReviewArtifact({
        title: 'PAN-4263',
        sourceBranch: 'feature/x',
        targetBranch: 'main',
        cwd: '/tmp/repo',
      });

    it('rejects when gh reports a rate limit instead of reading it as no PR', async () => {
      // PAN-6698: the door turns gh's rate-limit refusal into this error, which has a message and no stderr.
      runGhMock.mockRejectedValueOnce(new GitHubRateLimitedError(RATE_LIMIT_PAUSE));

      await expect(lookup('github')).rejects.toThrow(/rate limit/);
      expect(runGhMock).toHaveBeenCalledTimes(1);
    });

    it('discoverArtifact retries a rate limit and rejects with it once the retries run out', async () => {
      vi.useFakeTimers();
      runGhMock.mockRejectedValue(new GitHubRateLimitedError(RATE_LIMIT_PAUSE));

      const settled = getForgeAdapter('github')
        .discoverArtifact({ sourceBranch: 'feature/x', cwd: '/tmp/repo' })
        .catch((err: Error) => err);
      await vi.advanceTimersByTimeAsync(10_000);

      expect(String(await settled)).toMatch(/rate limit/);
      expect(runGhMock).toHaveBeenCalledTimes(3);
      runGhMock.mockReset();
    });

    it('rejects with gh\'s stderr when the lookup fails for another reason', async () => {
      runGhMock.mockRejectedValueOnce({ message: 'Command failed: gh pr view feature/x', stderr: 'HTTP 401: Bad credentials\n' });

      await expect(lookup('github')).rejects.toThrow('gh pr view feature/x failed: HTTP 401: Bad credentials');
    });

    it('returns null when gh reports no pull requests for the branch', async () => {
      runGhMock.mockRejectedValueOnce({ stderr: 'no pull requests found for branch "feature/x"\n' });

      await expect(getForgeAdapter('github').discoverArtifact({ sourceBranch: 'feature/x', cwd: '/tmp/repo' }))
        .resolves.toBeNull();
    });

    it('returns null when the branch PR gh finds is closed', async () => {
      runGhMock.mockResolvedValueOnce({
        stdout: '{"url":"https://github.com/eltmon/overdeck/pull/3670","number":3670,"state":"CLOSED"}',
      });

      await expect(getForgeAdapter('github').discoverArtifact({ sourceBranch: 'feature/x', cwd: '/tmp/repo' }))
        .resolves.toBeNull();
    });

    it('rejects with a timed-out message when the gh exec is killed by its timeout', async () => {
      runGhMock.mockRejectedValueOnce({ killed: true, signal: 'SIGTERM' });

      await expect(lookup('github')).rejects.toThrow(/timed out/);
    });

    it('rejects when glab mr list fails', async () => {
      execMock.mockRejectedValueOnce({ message: 'Command failed: glab mr list', stderr: '401 Unauthorized\n' });

      await expect(lookup('gitlab')).rejects.toThrow(/401/);
    });

    it('returns null when glab lists no merge requests', async () => {
      execMock.mockResolvedValueOnce({ stdout: '[]', stderr: '' });

      await expect(getForgeAdapter('gitlab').discoverArtifact({ sourceBranch: 'feature/x', cwd: '/tmp/repo' }))
        .resolves.toBeNull();
    });

    it('runs gh and glab with the caller env, so they read the trusted git dir (PAN-6772)', async () => {
      const env = { GIT_DIR: '/repo/.git/worktrees/x', GIT_WORK_TREE: '/tmp/repo' };
      // PAN-6698: gh runs through the metered runGh door; glab still execs a shell command.
      runGhMock.mockResolvedValueOnce({ stdout: '{"url":"https://github.com/o/r/pull/1","number":1,"state":"OPEN"}' });
      await getForgeAdapter('github').discoverArtifact({ sourceBranch: 'feature/x', cwd: '/tmp/repo', env });
      execMock.mockResolvedValueOnce({ stdout: '[]', stderr: '' });
      await getForgeAdapter('gitlab').discoverArtifact({ sourceBranch: 'feature/x', cwd: '/tmp/repo', env });
      runGhMock.mockResolvedValueOnce({ stdout: '[]' });
      await getForgeAdapter('github').findMergedArtifact({ sourceBranch: 'feature/x', cwd: '/tmp/repo', env });
      execMock.mockResolvedValueOnce({ stdout: '[]', stderr: '' });
      await getForgeAdapter('gitlab').findMergedArtifact({ sourceBranch: 'feature/x', cwd: '/tmp/repo', env });

      expect(runGhMock).toHaveBeenCalledTimes(2);
      expect(execMock).toHaveBeenCalledTimes(2);
      for (const [, options] of [...runGhMock.mock.calls, ...execMock.mock.calls]) {
        expect(options).toMatchObject({ cwd: '/tmp/repo', env });
      }
    });

    it('takes the PR number from the created URL when the post-create lookup fails', async () => {
      runGhMock
        .mockRejectedValueOnce({ stderr: 'no pull requests found for branch "feature/x"\n' })
        .mockResolvedValueOnce({ stdout: 'https://github.com/org/repo/pull/4251\n' })
        .mockRejectedValueOnce(new GitHubRateLimitedError(RATE_LIMIT_PAUSE));

      const result = await getForgeAdapter('github').createReviewArtifact({
        title: 'PAN-4263',
        body: 'Body',
        sourceBranch: 'feature/x',
        targetBranch: 'main',
        cwd: '/tmp/repo',
      });

      expect(result).toEqual({
        forge: 'github',
        created: true,
        url: 'https://github.com/org/repo/pull/4251',
        id: '4251',
      });
    });
  });

  it('falls back to gh for GitHub merges when the app is not configured', async () => {
    runGhMock.mockResolvedValueOnce({ stdout: '' });

    await getForgeAdapter('github').mergeReviewArtifact({
      forge: 'github',
      url: 'https://github.com/org/repo/pull/42',
      cwd: '/tmp/repo',
      method: 'squash',
    });

    // timeout 0: a gh merge has no kill timer.
    expect(runGhMock).toHaveBeenCalledWith(
      ['pr', 'merge', 'https://github.com/org/repo/pull/42', '--squash'],
      { caller: 'merge', cwd: '/tmp/repo', timeout: 0 },
    );
    expect(mergePullRequestWithAppMock).not.toHaveBeenCalled();
  });

  it('merges through gh on a repository the App does not cover (PAN-5153)', async () => {
    isGitHubAppConfiguredMock.mockReturnValue(true);
    appCoversRepoMock.mockResolvedValue(false);
    runGhMock.mockResolvedValueOnce({ stdout: '' });

    await getForgeAdapter('github').mergeReviewArtifact({
      forge: 'github',
      url: 'https://github.com/org/repo/pull/42',
      cwd: '/tmp/repo',
      method: 'squash',
    });

    expect(appCoversRepoMock).toHaveBeenCalledWith('org', 'repo');
    // timeout 0: a gh merge has no kill timer.
    expect(runGhMock).toHaveBeenCalledWith(
      ['pr', 'merge', 'https://github.com/org/repo/pull/42', '--squash'],
      { caller: 'merge', cwd: '/tmp/repo', timeout: 0 },
    );
    expect(mergePullRequestWithAppMock).not.toHaveBeenCalled();
    expect(getPullRequestStateMock).not.toHaveBeenCalled();
  });

  it('merges through gh when the input names no parseable repository (PAN-5153)', async () => {
    isGitHubAppConfiguredMock.mockReturnValue(true);
    parsePullRequestRefMock.mockImplementation(() => { throw new Error('Cannot parse GitHub PR reference'); });
    runGhMock.mockResolvedValueOnce({ stdout: '' });

    await getForgeAdapter('github').mergeReviewArtifact({
      forge: 'github',
      id: '42',
      cwd: '/tmp/repo',
      method: 'squash',
    });

    expect(runGhMock).toHaveBeenCalledWith(['pr', 'merge', '42', '--squash'], expect.anything());
    expect(mergePullRequestWithAppMock).not.toHaveBeenCalled();
    expect(getPullRequestStateMock).not.toHaveBeenCalled();
  });

  it('pins a gh merge to the expected head commit (#3983)', async () => {
    runGhMock.mockResolvedValueOnce({ stdout: '' });

    await getForgeAdapter('github').mergeReviewArtifact({
      forge: 'github',
      url: 'https://github.com/org/repo/pull/42',
      cwd: '/tmp/repo',
      method: 'squash',
      matchHeadCommit: 'ABC1234DEF',
    });

    expect(runGhMock).toHaveBeenCalledWith(
      ['pr', 'merge', 'https://github.com/org/repo/pull/42', '--squash', '--match-head-commit', 'abc1234def'],
      { caller: 'merge', cwd: '/tmp/repo', timeout: 0 },
    );
  });

  it('leaves an empty target and repository out of the gh argv, as the shell command did (PAN-6698)', async () => {
    runGhMock.mockResolvedValue({ stdout: '' });

    await getForgeAdapter('github').mergeReviewArtifact({ forge: 'github', method: 'squash' });

    expect(runGhMock).toHaveBeenCalledWith(['pr', 'merge', '--squash'], { caller: 'merge', cwd: undefined, timeout: 0 });
    runGhMock.mockReset();
  });

  it('comments and approves through gh with each value as one argv element (PAN-6698)', async () => {
    runGhMock.mockResolvedValue({ stdout: '' });
    const pr = { forge: 'github' as const, id: '42', repository: 'org/repo', cwd: '/tmp/repo' };

    await getForgeAdapter('github').commentOnArtifact({ ...pr, body: 'It\'s "done" $(now)' });
    await getForgeAdapter('github').commentOnArtifact({ ...pr, body: '' });
    await getForgeAdapter('github').approveReviewArtifact(pr);

    const options = { caller: 'merge', cwd: '/tmp/repo', timeout: 0 };
    expect(runGhMock.mock.calls).toEqual([
      [['pr', 'comment', '42', '--repo', 'org/repo', '--body-file', expect.stringMatching(/pan-gh-pr-comment-\d+\.md$/)], options],
      [['pr', 'comment', '42', '--repo', 'org/repo', '--body', ''], options],
      [['pr', 'review', '42', '--approve', '--repo', 'org/repo'], options],
    ]);
    runGhMock.mockReset();
  });

  it('runs gh merge and comment with the given trusted git environment (PAN-6735)', async () => {
    runGhMock.mockResolvedValue({ stdout: '' });
    const env = { GIT_DIR: '/project/.git/worktrees/feature-pan-1', GIT_WORK_TREE: '/tmp/repo' };
    const adapter = getForgeAdapter('github');

    await adapter.mergeReviewArtifact({ forge: 'github', url: 'https://github.com/org/repo/pull/42', cwd: '/tmp/repo', method: 'squash', env });
    await adapter.commentOnArtifact({ forge: 'github', url: 'https://github.com/org/repo/pull/42', cwd: '/tmp/repo', body: 'hi', env });

    expect(runGhMock).toHaveBeenCalledWith(expect.arrayContaining(['pr', 'merge']), expect.objectContaining({ cwd: '/tmp/repo', env }));
    expect(runGhMock).toHaveBeenCalledWith(expect.arrayContaining(['pr', 'comment']), expect.objectContaining({ cwd: '/tmp/repo', env }));
    runGhMock.mockReset();
  });

  it('refuses a pin that is not a commit SHA (#3983)', async () => {
    await expect(getForgeAdapter('github').mergeReviewArtifact({
      forge: 'github',
      url: 'https://github.com/org/repo/pull/42',
      method: 'squash',
      matchHeadCommit: 'main; rm -rf /',
    })).rejects.toThrow('is not a commit SHA');
    expect(runGhMock).not.toHaveBeenCalled();
    expect(execMock).not.toHaveBeenCalled();
  });

  it('refuses a GitHub App merge when the PR head moved off the pin (#3983)', async () => {
    isGitHubAppConfiguredMock.mockReturnValue(true);
    getPullRequestStateMock.mockResolvedValueOnce({
      owner: 'org',
      repo: 'repo',
      number: 42,
      state: 'OPEN',
      merged: false,
      mergeable: true,
      mergeableState: 'clean',
      draft: false,
      headSha: 'fff999',
      baseBranch: 'main',
      checksPending: false,
      checksFailed: false,
    });

    await expect(getForgeAdapter('github').mergeReviewArtifact({
      forge: 'github',
      url: 'https://github.com/org/repo/pull/42',
      method: 'squash',
      matchHeadCommit: 'abc1234',
    })).rejects.toThrow('not the pinned abc1234');
    expect(mergePullRequestWithAppMock).not.toHaveBeenCalled();
  });

  it('merges GitHub PRs through the GitHub App once checks settle', async () => {
    vi.useFakeTimers();
    isGitHubAppConfiguredMock.mockReturnValue(true);
    getPullRequestStateMock
      .mockResolvedValueOnce({
        owner: 'org',
        repo: 'repo',
        number: 42,
        state: 'OPEN',
        merged: false,
        mergeable: null,
        mergeableState: 'unknown',
        draft: false,
        headSha: 'abc123',
        baseBranch: 'main',
        checksPending: true,
        checksFailed: false,
      })
      .mockResolvedValueOnce({
        owner: 'org',
        repo: 'repo',
        number: 42,
        state: 'OPEN',
        merged: false,
        mergeable: true,
        mergeableState: 'clean',
        draft: false,
        headSha: 'abc123',
        baseBranch: 'main',
        checksPending: false,
        checksFailed: false,
      });
    mergePullRequestWithAppMock.mockResolvedValue({ merged: true });

    const mergePromise = getForgeAdapter('github').mergeReviewArtifact({
      forge: 'github',
      url: 'https://github.com/org/repo/pull/42',
      cwd: '/tmp/repo',
      method: 'squash',
    });
    await vi.runAllTimersAsync();
    await mergePromise;

    expect(appCoversRepoMock).toHaveBeenCalledWith('org', 'repo');
    expect(getPullRequestStateMock).toHaveBeenCalledTimes(2);
    expect(mergePullRequestWithAppMock).toHaveBeenCalledWith('org', 'repo', 42, 'squash', 'abc123');
    expect(runGhMock).not.toHaveBeenCalled();
    expect(execMock).not.toHaveBeenCalled();
  });

  it('treats already merged GitHub PRs as success', async () => {
    isGitHubAppConfiguredMock.mockReturnValue(true);
    getPullRequestStateMock.mockResolvedValue({
      owner: 'org',
      repo: 'repo',
      number: 42,
      state: 'CLOSED',
      merged: true,
      mergeable: false,
      mergeableState: 'clean',
      draft: false,
      headSha: 'abc123',
      baseBranch: 'main',
      checksPending: false,
      checksFailed: false,
    });

    await expect(
      getForgeAdapter('github').mergeReviewArtifact({
        forge: 'github',
        url: 'https://github.com/org/repo/pull/42',
        cwd: '/tmp/repo',
        method: 'squash',
      })
    ).resolves.toBeUndefined();

    expect(mergePullRequestWithAppMock).not.toHaveBeenCalled();
  });

  it('merges GitLab review artifacts via glab mr merge, with auto-merge off, and confirms the merge (PAN-5826)', async () => {
    const mr = { iid: 62, project_id: 7, state: 'opened', sha: 'abc1234', detailed_merge_status: 'mergeable', head_pipeline: null };
    execMock
      .mockResolvedValueOnce({ stdout: JSON.stringify(mr), stderr: '' })
      .mockResolvedValueOnce({ stdout: '', stderr: '' })
      .mockResolvedValueOnce({ stdout: JSON.stringify({ ...mr, state: 'merged' }), stderr: '' });

    await getForgeAdapter('gitlab').mergeReviewArtifact({
      forge: 'gitlab',
      id: '62',
      method: 'squash',
    });

    expect(execMock.mock.calls.map(([command]) => command)).toEqual([
      'glab mr view 62 --output json',
      'glab mr merge 62 --squash --auto-merge=false --yes',
      'glab mr view 62 --output json',
    ]);
  });

  describe('GitHub readMergeReadiness (PAN-5826)', () => {
    const pr = {
      owner: 'org', repo: 'repo', number: 42, state: 'OPEN', merged: false, mergeable: true,
      mergeableState: 'clean', draft: false, headSha: 'abc1234def', baseBranch: 'main',
      checksPending: false, checksFailed: false,
    };
    const read = () => getForgeAdapter('github').readMergeReadiness({
      forge: 'github', url: 'https://github.com/org/repo/pull/42', matchHeadCommit: 'abc1234',
    });

    it.each([
      ['ready', pr, { state: 'ready' }],
      ['merged', { ...pr, merged: true }, { state: 'merged' }],
      ['failing checks', { ...pr, checksFailed: true }, { state: 'blocked', reason: 'has failing required checks' }],
      ['checks running', { ...pr, checksPending: true, mergeableState: 'unstable' }, { state: 'pending', reason: 'merge state is unstable, checks running' }],
      ['head moved', { ...pr, headSha: 'fff999' }, { state: 'blocked', reason: 'head is fff999, not the pinned abc1234' }],
    ])('reads %s through the GitHub App', async (_label, state, expected) => {
      isGitHubAppConfiguredMock.mockReturnValue(true);
      getPullRequestStateMock.mockResolvedValueOnce(state);

      await expect(read()).resolves.toEqual(expected);
    });

    it('reads a PR the App does not cover as ready, since gh never arms a merge', async () => {
      await expect(read()).resolves.toEqual({ state: 'ready' });
      expect(getPullRequestStateMock).not.toHaveBeenCalled();
    });
  });

  it('has a GitHub merge timeout of at least 15 minutes', () => {
    expect(GITHUB_MERGE_TIMEOUT_MS).toBe(15 * 60 * 1000);
  });
});
