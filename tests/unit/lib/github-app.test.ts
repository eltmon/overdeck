import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { execFileMock, existsSyncMock, readFileSyncMock, signMock } = vi.hoisted(() => ({
  execFileMock: vi.fn(),
  existsSyncMock: vi.fn(() => true),
  readFileSyncMock: vi.fn((path: string) => {
    if (path.endsWith('app-id')) return '12345';
    if (path.endsWith('installation-id')) return '67890';
    if (path.endsWith('private-key.pem')) return 'private-key';
    return '';
  }),
  signMock: vi.fn(() => 'jwt-signature'),
}));

vi.mock('fs', () => ({
  existsSync: existsSyncMock,
  readFileSync: readFileSyncMock,
}));

vi.mock('crypto', () => ({
  createSign: vi.fn(() => ({
    update: vi.fn(),
    sign: signMock,
  })),
}));

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>();
  const execFile = execFileMock;
  Object.assign(execFile, {
    [Symbol.for('nodejs.util.promisify.custom')]: vi.fn((command: string, args: string[], options: unknown) =>
      Promise.resolve(execFile(command, args, options))),
  });
  return { ...actual, execFile };
});

// PAN-5153 W3: the per-repository installation lookup is replaced by
// `repoLookupMock`. Its default rejects, which keeps today's behavior (the
// home installation's token, coverage assumed), so no test here sends a real
// `/repos/{owner}/{repo}/installation` request. The lookup's own behavior is
// covered in github-app-installations.test.ts.
const { repoLookupMock, resolveWorkspaceRemoteMock } = vi.hoisted(() => ({
  repoLookupMock: vi.fn<(owner: string, repo: string) => Promise<string | null>>(),
  resolveWorkspaceRemoteMock: vi.fn<(workspacePath: string) => Promise<{ owner: string; repo: string }>>(),
}));

vi.mock('../../../src/lib/github-app-installations.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/github-app-installations.js')>();
  const auth = await import('../../../src/lib/github-app-auth.js');
  const lookup = (owner: string, repo: string) => repoLookupMock(owner, repo);
  return {
    ...actual,
    resolveRepoInstallationId: lookup,
    appCoversRepo: async (owner: string, repo: string) => {
      try { return (await lookup(owner, repo)) !== null; } catch { return auth.isGitHubAppConfigured(); }
    },
    getRepoInstallationToken: async (owner: string, repo: string) => {
      if (!auth.isGitHubAppConfigured()) return null;
      let id: string | null;
      try { id = await lookup(owner, repo); } catch { return auth.getInstallationAccessToken(); }
      return id === null ? null : auth.getInstallationAccessToken(id);
    },
    installationTokenForApiPath: async (path: string) => {
      const target = actual.repoFromApiPath(path);
      const id = target ? await lookup(target.owner, target.repo).catch(() => null) : null;
      return auth.getInstallationAccessToken(id ?? undefined);
    },
  };
});

vi.mock('../../../src/lib/github-credentials.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../src/lib/github-credentials.js')>();
  return { ...actual, resolveWorkspaceRemote: resolveWorkspaceRemoteMock };
});

import {
  GITHUB_API_TIMEOUT_MS,
  GitHubRequestTimeoutError,
  createIssueWithApp,
  generateInstallationToken,
  getBotIdentity,
  getCiCheckRunsState,
  getIssueState,
  getMergeBackendStatus,
  getPullRequestState,
  isIntegrationPermissionError,
  listOpenIssuesWithLabels,
  listPullRequestsForHead,
  mergePullRequestWithApp,
  postOverdeckTestsStatus,
  refreshWorkspaceToken,
  reportCommitStatus,
  resetAppBotLoginCache,
  resetInstallationTokenCacheForTests,
  resolveAppBotLogin,
  verifyAppCanMerge,
} from '../../../src/lib/github-app.js';
import { getInstallationAccessToken } from '../../../src/lib/github-app-auth.js';

// PAN-4264: installation tokens are memoized per process; every test starts
// without one so its fetch mock sees the mint it expects.
beforeEach(() => {
  repoLookupMock.mockReset();
  repoLookupMock.mockRejectedValue(new Error('no installation lookup in this test'));
  resolveWorkspaceRemoteMock.mockReset();
  resetInstallationTokenCacheForTests();
});

// #4066 review (R3-2): the bot whose reviews approve a merge is the installed
// App's (here `overdeck-agent`, App 4205044), never a hard-coded login.
describe('the App bot identity', () => {
  const fetchMock = vi.fn();
  const defaultReadFile = readFileSyncMock.getMockImplementation()!;
  const withSlugFile = (slug: string | null) => readFileSyncMock.mockImplementation((path: string) => {
    if (path.endsWith('app-slug')) {
      if (slug === null) throw new Error('ENOENT: app-slug');
      return `${slug}\n`;
    }
    return defaultReadFile(path);
  });

  beforeEach(() => {
    vi.clearAllMocks();
    resetAppBotLoginCache();
    existsSyncMock.mockReturnValue(true);
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    readFileSyncMock.mockImplementation(defaultReadFile);
    existsSyncMock.mockReturnValue(true);
    vi.unstubAllGlobals();
    resetAppBotLoginCache();
  });

  it('names the bot from the app-slug file the App setup writes', async () => {
    withSlugFile('overdeck-agent');
    await expect(resolveAppBotLogin()).resolves.toBe('overdeck-agent[bot]');
    expect(getBotIdentity().name).toBe('overdeck-agent[bot]');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('asks GitHub for the App slug under its JWT when the file is missing, once', async () => {
    withSlugFile(null);
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ id: 4205044, slug: 'overdeck-agent' }), { status: 200 }));
    await expect(resolveAppBotLogin()).resolves.toBe('overdeck-agent[bot]');
    await expect(resolveAppBotLogin()).resolves.toBe('overdeck-agent[bot]');
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.github.com/app');
    expect((fetchMock.mock.calls[0]![1] as RequestInit).headers).toEqual(expect.objectContaining({
      Authorization: expect.stringMatching(/^Bearer /),
    }));
  });

  it('fails closed, and retries later, when the configured App slug cannot be read', async () => {
    withSlugFile(null);
    fetchMock.mockResolvedValueOnce(new Response('Bad credentials', { status: 401 }));
    await expect(resolveAppBotLogin()).rejects.toThrow('GET /app failed: 401');
    fetchMock.mockResolvedValueOnce(new Response(JSON.stringify({ slug: 'overdeck-agent' }), { status: 200 }));
    await expect(resolveAppBotLogin()).resolves.toBe('overdeck-agent[bot]');
  });

  it('refuses a slug that is not one', async () => {
    withSlugFile('not a slug; rm -rf');
    fetchMock.mockResolvedValue(new Response(JSON.stringify({ slug: '' }), { status: 200 }));
    await expect(resolveAppBotLogin()).rejects.toThrow('no slug');
  });

  it('is null without an App', async () => {
    existsSyncMock.mockReturnValue(false);
    await expect(resolveAppBotLogin()).resolves.toBeNull();
  });
});

describe('getMergeBackendStatus', () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('returns the GitHub App backend when credentials are configured', async () => {
    await expect(getMergeBackendStatus({
      isConfigured: () => true,
      checkGhAuth: vi.fn(async () => true),
    })).resolves.toMatchObject({
      available: true,
      mode: 'app',
    });
  });

  it('falls back to gh CLI when the App is not configured and gh is authenticated', async () => {
    await expect(getMergeBackendStatus({
      isConfigured: () => false,
      checkGhAuth: vi.fn(async () => true),
    })).resolves.toMatchObject({
      available: true,
      mode: 'gh-cli',
    });
  });

  it('reports no backend when neither the App nor gh CLI is available', async () => {
    await expect(getMergeBackendStatus({
      isConfigured: () => false,
      checkGhAuth: vi.fn(async () => false),
    })).resolves.toMatchObject({
      available: false,
      mode: 'none',
    });
  });

  it('default gh auth check resolves false when gh auth status fails', async () => {
    execFileMock.mockRejectedValue(new Error('gh not found'));

    await expect(getMergeBackendStatus({
      isConfigured: () => false,
    })).resolves.toMatchObject({
      available: false,
      mode: 'none',
    });
    // PAN-6698: the check execs through the metered runGh door, which adds its own exec options.
    expect(execFileMock).toHaveBeenCalledWith('gh', ['auth', 'status'], expect.objectContaining({ timeout: 5000 }));
  });
});

describe('getCiCheckRunsState', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  async function loadState(checkRuns: Array<{ name: string; status: string; conclusion: string | null }>) {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'token', expires_at: '2026-06-10T00:00:00Z' }), { status: 201 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ check_runs: checkRuns }), { status: 200 }));

    return getCiCheckRunsState('eltmon', 'overdeck', 'abc123');
  }

  it('returns green from check-runs only when at least one run succeeded and none are pending or failed', async () => {
    const state = await loadState([
      { name: 'build (22)', status: 'completed', conclusion: 'success' },
      { name: 'test', status: 'completed', conclusion: 'success' },
      { name: 'Mintlify Deployment', status: 'completed', conclusion: 'skipped' },
    ]);

    expect(state).toMatchObject({
      verdict: 'green',
      green: true,
      pending: false,
      failed: false,
      total: 3,
      successCount: 2,
      pendingCount: 0,
      failedCount: 0,
    });
    const urls = fetchMock.mock.calls.map((call) => String(call[0]));
    expect(urls.some((url) => url.includes('/commits/abc123/check-runs'))).toBe(true);
    expect(urls.some((url) => url.includes('/commits/abc123/status'))).toBe(false);
  });

  it('returns pending for incomplete runs and for commits with zero successful check-runs', async () => {
    await expect(loadState([
      { name: 'build (22)', status: 'completed', conclusion: 'success' },
      { name: 'test', status: 'in_progress', conclusion: null },
    ])).resolves.toMatchObject({ verdict: 'pending', green: false, pending: true, failed: false, pendingCount: 1 });

    await expect(loadState([])).resolves.toMatchObject({ verdict: 'pending', green: false, pending: true, failed: false, total: 0 });
  });

  it('returns red for failed, timed-out, cancelled, or action-required completed runs', async () => {
    await expect(loadState([
      { name: 'build (22)', status: 'completed', conclusion: 'success' },
      { name: 'test', status: 'completed', conclusion: 'timed_out' },
    ])).resolves.toMatchObject({ verdict: 'red', green: false, pending: false, failed: true, failedCount: 1 });

    await expect(loadState([
      { name: 'build (22)', status: 'completed', conclusion: 'cancelled' },
    ])).resolves.toMatchObject({ verdict: 'red', green: false, pending: false, failed: true, failedCount: 1 });
  });

  it('excludes advisory check runs without suppressing real failures', async () => {
    await expect(loadState([
      { name: 'test', status: 'completed', conclusion: 'success' },
      { name: 'coderabbitai[bot]', status: 'completed', conclusion: 'failure' },
    ])).resolves.toMatchObject({ verdict: 'green', green: true, failed: false, total: 1, failedCount: 0 });

    await expect(loadState([
      { name: 'test', status: 'completed', conclusion: 'failure' },
      { name: 'coderabbitai[bot]', status: 'completed', conclusion: 'failure' },
    ])).resolves.toMatchObject({ verdict: 'red', green: false, failed: true, total: 1, failedCount: 1 });
  });

  it('fetches paginated check-runs before deciding the commit is green', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'token', expires_at: '2026-06-10T00:00:00Z' }), { status: 201 }))
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ check_runs: [{ name: 'build (22)', status: 'completed', conclusion: 'success' }] }),
        {
          status: 200,
          headers: {
            link: '<https://api.github.com/repos/eltmon/overdeck/commits/abc123/check-runs?per_page=100&page=2>; rel="next"',
          },
        },
      ))
      .mockResolvedValueOnce(new Response(
        JSON.stringify({ check_runs: [{ name: 'test', status: 'in_progress', conclusion: null }] }),
        { status: 200 },
      ));

    const state = await getCiCheckRunsState('eltmon', 'overdeck', 'abc123');

    expect(state).toMatchObject({
      verdict: 'pending',
      green: false,
      pending: true,
      failed: false,
      total: 2,
      successCount: 1,
      pendingCount: 1,
    });
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
      'https://api.github.com/app/installations/67890/access_tokens',
      'https://api.github.com/repos/eltmon/overdeck/commits/abc123/check-runs?per_page=100',
      'https://api.github.com/repos/eltmon/overdeck/commits/abc123/check-runs?per_page=100&page=2',
    ]);
  });
});

describe('getPullRequestState', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mockPullRequestState(
    statuses: Array<{ context: string; state: string }>,
    checkRuns: Array<{ name: string; status: string; conclusion: string | null }> = [
      { name: 'test', status: 'completed', conclusion: 'success' },
    ],
  ): void {
    fetchMock.mockImplementation(async (input: string | URL | Request) => {
      const url = String(input);
      if (url.endsWith('/app/installations/67890/access_tokens')) {
        return new Response(JSON.stringify({ token: 'token', expires_at: '2026-06-10T00:00:00Z' }), { status: 201 });
      }
      if (url.endsWith('/repos/eltmon/overdeck/pulls/42')) {
        return new Response(JSON.stringify({
          html_url: 'https://github.com/eltmon/overdeck/pull/42',
          state: 'open',
          mergeable: true,
          mergeable_state: 'unstable',
          draft: false,
          head: { sha: 'abc123', ref: 'feature/pan-42' },
          base: { ref: 'main' },
        }), { status: 200 });
      }
      if (url.endsWith('/repos/eltmon/overdeck/commits/abc123/status')) {
        return new Response(JSON.stringify({ state: 'failure', statuses }), { status: 200 });
      }
      if (url.endsWith('/repos/eltmon/overdeck/commits/abc123/check-runs')) {
        return new Response(JSON.stringify({ check_runs: checkRuns }), { status: 200 });
      }
      throw new Error(`Unexpected GitHub API request: ${url}`);
    });
  }

  it('ignores an advisory commit status when every real check is green', async () => {
    mockPullRequestState([
      { context: 'test', state: 'success' },
      { context: 'CodeRabbit', state: 'failure' },
    ]);

    await expect(getPullRequestState('eltmon', 'overdeck', 42))
      .resolves.toMatchObject({ headRef: 'feature/pan-42', checksPending: false, checksFailed: false });
  });

  it('still fails when a real commit status fails', async () => {
    mockPullRequestState([
      { context: 'test', state: 'failure' },
      { context: 'CodeRabbit', state: 'failure' },
    ]);

    await expect(getPullRequestState('eltmon', 'overdeck', 42))
      .resolves.toMatchObject({ checksFailed: true });
  });
});

describe('App REST shared helpers', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function tokenResponse() {
    return new Response(JSON.stringify({ token: 'token', expires_at: '2026-06-10T00:00:00Z' }), { status: 201 });
  }

  it('lists pull requests for an owner-qualified head ref via REST', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify([
        {
          number: 123,
          html_url: 'https://github.com/eltmon/overdeck/pull/123',
          state: 'closed',
          merged: true,
          merged_at: '2026-07-03T12:00:00Z',
          merge_commit_sha: 'abc123',
          updated_at: '2026-07-03T12:00:05Z',
          head: { sha: 'def456', repo: { id: 1 } },
          base: { repo: { id: 1 } },
        },
        // A fork under the same owner matches `head=owner:branch` too (PAN-6285).
        { number: 124, state: 'open', head: { sha: 'aaa', repo: { id: 2 } }, base: { repo: { id: 1 } } },
        { number: 125, state: 'open', head: { sha: 'bbb', repo: null }, base: { repo: { id: 1 } } },
      ]), { status: 200 }));

    const result = await listPullRequestsForHead('eltmon', 'overdeck', 'feature/pan-2265', 'all');

    expect(result).toEqual([{
      number: 123,
      state: 'closed',
      merged: true,
      mergedAt: '2026-07-03T12:00:00Z',
      mergeCommit: 'abc123',
      updatedAt: '2026-07-03T12:00:05Z',
      url: 'https://github.com/eltmon/overdeck/pull/123',
      headSha: 'def456',
    }]);
    const url = new URL(String(fetchMock.mock.calls[1][0]));
    expect(url.pathname).toBe('/repos/eltmon/overdeck/pulls');
    expect(url.searchParams.get('head')).toBe('eltmon:feature/pan-2265');
    expect(url.searchParams.get('state')).toBe('all');
  });

  it('returns issue state via REST', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({ state: 'closed' }), { status: 200 }));

    await expect(getIssueState('eltmon', 'overdeck', 2265)).resolves.toEqual({ state: 'closed' });

    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
      'https://api.github.com/app/installations/67890/access_tokens',
      'https://api.github.com/repos/eltmon/overdeck/issues/2265',
    ]);
  });

  it('lists open issue labels with REST pagination and excludes pull requests', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify([
        {
          number: 1,
          labels: [{ name: 'pan-2265' }, { name: 'backend' }],
        },
        {
          number: 2,
          pull_request: { url: 'https://api.github.com/repos/eltmon/overdeck/pulls/2' },
          labels: [{ name: 'pan-2265' }],
        },
      ]), {
        status: 200,
        headers: {
          link: '<https://api.github.com/repos/eltmon/overdeck/issues?state=open&per_page=100&page=2>; rel="next"',
        },
      }))
      .mockResolvedValueOnce(new Response(JSON.stringify([
        {
          number: 3,
          labels: ['infra', { name: null }, { name: 'rate-limit' }],
        },
      ]), { status: 200 }));

    const result = await listOpenIssuesWithLabels('eltmon', 'overdeck');

    expect(result).toEqual([
      { number: 1, labels: ['pan-2265', 'backend'] },
      { number: 3, labels: ['infra', 'rate-limit'] },
    ]);
    expect(fetchMock.mock.calls.map((call) => String(call[0]))).toEqual([
      'https://api.github.com/app/installations/67890/access_tokens',
      'https://api.github.com/repos/eltmon/overdeck/issues?state=open&per_page=100',
      'https://api.github.com/repos/eltmon/overdeck/issues?state=open&per_page=100&page=2',
    ]);
  });

  it('exports Effect wrappers for all shared helpers', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify([
        { number: 4, state: 'open', merged: false, merged_at: null, merge_commit_sha: null, head: { repo: { id: 1 } }, base: { repo: { id: 1 } } },
      ]), { status: 200 }))
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({ state: 'open' }), { status: 200 }))
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify([
        { number: 5, labels: [{ name: 'ready' }] },
      ]), { status: 200 }));

    await expect(listPullRequestsForHead('eltmon', 'overdeck', 'feature/pan-2265', 'open'))
      .resolves.toMatchObject([{ number: 4, state: 'open', merged: false }]);
    await expect(getIssueState('eltmon', 'overdeck', 2265))
      .resolves.toEqual({ state: 'open' });
    await expect(listOpenIssuesWithLabels('eltmon', 'overdeck'))
      .resolves.toEqual([{ number: 5, labels: ['ready'] }]);
  });
});

describe('verifyAppCanMerge', () => {
  it('returns canMerge:true when the App has pull_requests:write and contents:write', async () => {
    const result = await verifyAppCanMerge({
      isConfigured: () => true,
      generateToken: async () => ({
        token: 'token',
        expiresAt: '2026-07-07T00:00:00Z',
        permissions: { pull_requests: 'write', contents: 'write' },
      }),
    });
    expect(result).toMatchObject({ configured: true, canMerge: true, missing: [] });
    expect(result.detail).toContain('merge permissions');
  });

  it('returns missing pull_requests:write when the permission is not write', async () => {
    const result = await verifyAppCanMerge({
      isConfigured: () => true,
      generateToken: async () => ({
        token: 'token',
        expiresAt: '2026-07-07T00:00:00Z',
        permissions: { contents: 'write' },
      }),
    });
    expect(result).toMatchObject({ configured: true, canMerge: false, missing: ['pull_requests:write'] });
    expect(result.detail).toContain('pull_requests:write');
  });

  it('returns missing contents:write when the permission is not write', async () => {
    const result = await verifyAppCanMerge({
      isConfigured: () => true,
      generateToken: async () => ({
        token: 'token',
        expiresAt: '2026-07-07T00:00:00Z',
        permissions: { pull_requests: 'write' },
      }),
    });
    expect(result).toMatchObject({ configured: true, canMerge: false, missing: ['contents:write'] });
    expect(result.detail).toContain('contents:write');
  });

  it('returns missing both permissions when neither is granted', async () => {
    const result = await verifyAppCanMerge({
      isConfigured: () => true,
      generateToken: async () => ({
        token: 'token',
        expiresAt: '2026-07-07T00:00:00Z',
        permissions: {},
      }),
    });
    expect(result.missing).toEqual(['pull_requests:write', 'contents:write']);
    expect(result.canMerge).toBe(false);
  });

  it('returns a neutral not-configured result and mints no token when the App is not configured', async () => {
    const generateToken = vi.fn();
    const result = await verifyAppCanMerge({
      isConfigured: () => false,
      generateToken,
    });
    expect(result.configured).toBe(false);
    expect(generateToken).not.toHaveBeenCalled();
  });
});

describe('without an App', () => {
  it('names pan github connect when a token is requested', async () => {
    const { generateInstallationTokenBody, getInstallationAccessToken } = await import('../../../src/lib/github-app-auth.js');
    existsSyncMock.mockReturnValue(false);
    try {
      await expect(generateInstallationTokenBody()).rejects.toThrow('pan github connect');
      await expect(getInstallationAccessToken()).rejects.toThrow('pan github connect');
    } finally {
      existsSyncMock.mockReturnValue(true);
    }
  });
});

describe('isIntegrationPermissionError', () => {
  it('returns true for a 403 "Resource not accessible by integration" message', () => {
    expect(isIntegrationPermissionError('GitHub merge failed: 403 {"message":"Resource not accessible by integration"}')).toBe(true);
  });

  it('returns false for transient network errors', () => {
    expect(isIntegrationPermissionError('fetch failed: ECONNRESET')).toBe(false);
    expect(isIntegrationPermissionError('fetch failed: ETIMEDOUT')).toBe(false);
  });

  it('returns false for timeout and mergeable-state errors', () => {
    expect(isIntegrationPermissionError('Timed out waiting for GitHub PR #123 to become mergeable')).toBe(false);
    expect(isIntegrationPermissionError('GitHub merge failed: 409 {"message":"Head branch was modified"}')).toBe(false);
    expect(isIntegrationPermissionError('GitHub merge failed: 422 {"message":"Required status check"}')).toBe(false);
    expect(isIntegrationPermissionError('GitHub merge failed: 405 Method Not Allowed')).toBe(false);
  });
});

describe('postOverdeckTestsStatus sha binding (PAN-3847)', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    execFileMock.mockClear();
    fetchMock.mockImplementation((input: unknown) => {
      const url = String(input);
      if (url.includes('/access_tokens')) {
        return Promise.resolve(new Response(JSON.stringify({ token: 'token', expires_at: '2026-09-18T00:00:00Z' }), { status: 201 }));
      }
      return Promise.resolve(new Response('{}', { status: 201 }));
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('posts to /statuses/<sha> with the caller-provided sha and never shells out to git', async () => {
    const testedSha = 'deadbeefdeadbeefdeadbeefdeadbeefdeadbeef';

    await postOverdeckTestsStatus(
      '/workspaces/feature-pan-3847',
      'eltmon',
      'overdeck',
      'success',
      'Verification gate passed (changed-file scope)',
      testedSha,
    );

    const statusCall = fetchMock.mock.calls.find((call) => String(call[0]).includes('/statuses/'));
    expect(statusCall).toBeDefined();
    expect(String(statusCall![0])).toBe(`https://api.github.com/repos/eltmon/overdeck/statuses/${testedSha}`);
    expect(execFileMock.mock.calls.some((call) => String(call[1]).includes('rev-parse'))).toBe(false);
    expect(execFileMock.mock.calls.some((call) => String(call[0]).includes('rev-parse'))).toBe(false);
  });

});

describe('GitHub App request timeout (PAN-4047)', () => {
  const fetchMock = vi.fn();

  function tokenResponse() {
    return new Response(JSON.stringify({ token: 'token', expires_at: '2026-09-24T00:00:00Z' }), { status: 201 });
  }

  /** A fetch that never answers; it settles only when its signal aborts, like real fetch. */
  function hangUntilAborted(_input: unknown, init?: RequestInit): Promise<Response> {
    return new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(init.signal?.reason));
    });
  }

  beforeEach(() => {
    vi.useFakeTimers();
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('fails the installation-token fetch with a typed timeout instead of hanging', async () => {
    fetchMock.mockImplementation(hangUntilAborted);
    let settled = false;
    const result = Effect.runPromise(Effect.flip(generateInstallationToken()))
      .finally(() => { settled = true; });

    await vi.advanceTimersByTimeAsync(GITHUB_API_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);

    const error = await result;
    expect(error._tag).toBe('GitHubApiError');
    expect(error.message).toContain(`timed out after ${GITHUB_API_TIMEOUT_MS}ms`);
    if (error._tag === 'GitHubApiError') {
      expect(error.cause).toBeInstanceOf(GitHubRequestTimeoutError);
    }
    const init = fetchMock.mock.calls[0][1] as RequestInit;
    expect(init.signal?.aborted).toBe(true);
  });

  it('rejects an API call with GitHubRequestTimeoutError when the request never answers', async () => {
    // Never settles and ignores the signal: the bound must hold regardless.
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockImplementationOnce(() => new Promise<Response>(() => {}));

    const assertion = expect(getIssueState('eltmon', 'overdeck', 4047)).rejects.toBeInstanceOf(GitHubRequestTimeoutError);
    await vi.advanceTimersByTimeAsync(GITHUB_API_TIMEOUT_MS);
    await assertion;

    const init = fetchMock.mock.calls[1][1] as RequestInit;
    expect(init.signal?.aborted).toBe(true);
  });

  it('bounds the merge request too', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockImplementationOnce(hangUntilAborted);

    const assertion = expect(mergePullRequestWithApp('eltmon', 'overdeck', 4047)).rejects.toMatchObject({
      name: 'GitHubRequestTimeoutError',
      operation: 'PUT /repos/eltmon/overdeck/pulls/4047/merge',
      timeoutMs: GITHUB_API_TIMEOUT_MS,
    });
    await vi.advanceTimersByTimeAsync(GITHUB_API_TIMEOUT_MS);
    await assertion;
  });

  it('clears the timer once a request answers', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({ state: 'open' }), { status: 200 }));

    await expect(getIssueState('eltmon', 'overdeck', 4047)).resolves.toEqual({ state: 'open' });
    expect(vi.getTimerCount()).toBe(0);
  });
});

// PAN-4264 Work Item 4: the App REST door is metered in the `app` pool and a
// rate-limit refusal becomes a typed error plus a pause.
describe('App REST quota metering (PAN-4264)', () => {
  const fetchMock = vi.fn();
  const originalHome = process.env.OVERDECK_HOME;
  let home: string;

  beforeEach(async () => {
    const { mkdtemp } = await import('fs/promises');
    const { tmpdir } = await import('os');
    home = await mkdtemp(`${tmpdir()}/pan-app-quota-`);
    process.env.OVERDECK_HOME = home;
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    const { flushLedgerWrites } = await import('../../../src/lib/github-quota/ledger.js');
    await flushLedgerWrites();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    const { rm } = await import('fs/promises');
    await rm(home, { recursive: true, force: true });
  });

  function tokenResponse() {
    return new Response(JSON.stringify({ token: 'token', expires_at: '2099-06-10T00:00:00Z' }), { status: 201 });
  }

  async function readLedgerLines(): Promise<Array<Record<string, unknown>>> {
    const { readFile } = await import('fs/promises');
    const { flushLedgerWrites, ledgerFilePath } = await import('../../../src/lib/github-quota/ledger.js');
    await flushLedgerWrites();
    const raw = await readFile(ledgerFilePath(Date.now()), 'utf8');
    return raw.trim().split('\n').map((line) => JSON.parse(line) as Record<string, unknown>);
  }

  it('appends an app-pool ledger line with the rate-limit headers for a 200', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({ state: 'open' }), {
        status: 200,
        headers: { 'x-ratelimit-remaining': '4990', 'x-ratelimit-limit': '5000', 'x-ratelimit-reset': '1790000000' },
      }));

    await expect(getIssueState('eltmon', 'overdeck', 4264)).resolves.toEqual({ state: 'open' });

    // PAN-6698: the token mint is recorded at cost 0; the issue read carries the door's default caller.
    const lines = await readLedgerLines();
    expect(lines.filter((l) => l.cost === 0)).toEqual([expect.objectContaining({
      pool: 'app', family: 'core', op: 'POST app/installations/:n/access_tokens', status: 201, outcome: 'ok',
    })]);
    const [line] = lines.filter((l) => l.cost !== 0);
    expect(line).toMatchObject({
      kind: 'call', caller: 'lifecycle', pool: 'app', bucket: 'rest', cost: 1, estimated: false, outcome: 'ok',
      remaining: 4990, limit: 5000, resetAt: new Date(1790000000 * 1000).toISOString(),
      family: 'core', op: 'GET repos/:o/:r/issues/:n', status: 200,
    });
  });

  it('throws under a test runner for an App call nobody named (PAN-6698 FR-3)', async () => {
    const { githubApi } = await import('../../../src/lib/github-app.js');
    fetchMock.mockResolvedValueOnce(tokenResponse());

    await expect(githubApi('/repos/eltmon/overdeck/topics')).rejects.toThrow('beginAppRestCall: no GitHub caller');
    // Only the token mint reached GitHub.
    expect(fetchMock.mock.calls.every(([url]) => String(url).includes('/access_tokens'))).toBe(true);
  });

  it('records the merge PUT as merge even inside a read-model poller context, so a pause never skips it (PAN-6698)', async () => {
    const { withGitHubCaller } = await import('../../../src/lib/github-quota/caller-context.js');
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({ merged: true }), { status: 200 }));

    // `close-out` is a non-essential caller; only non-essential callers are skipped during a pause.
    await expect(withGitHubCaller('close-out', () => mergePullRequestWithApp('eltmon', 'overdeck', 7, 'squash', 'abc123')))
      .resolves.toEqual({ merged: true, message: undefined });

    const merge = (await readLedgerLines()).find((l) => l.op === 'PUT repos/:o/:r/pulls/:n/merge');
    expect(merge).toMatchObject({ caller: 'merge', pool: 'app', family: 'core', status: 200, outcome: 'ok' });
  });

  it('records a refused merge PUT and keeps the merge error the merge loop reads (PAN-6698)', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(new Response('{"message":"You have exceeded a secondary rate limit."}', {
        status: 403, headers: { 'retry-after': '30' },
      }));

    await expect(mergePullRequestWithApp('eltmon', 'overdeck', 7))
      .rejects.toThrow('GitHub merge failed: 403 {"message":"You have exceeded a secondary rate limit."}');

    const { readFile } = await import('fs/promises');
    const { getGitHubQuotaDir } = await import('../../../src/lib/github-quota/ledger.js');
    const pauseFile = JSON.parse(await readFile(`${getGitHubQuotaDir()}/pause.json`, 'utf8'));
    expect(pauseFile.pauses['app:rest:core']).toMatchObject({ pool: 'app', bucket: 'rest', family: 'core', kind: 'secondary', caller: 'merge' });
    const refused = (await readLedgerLines()).find((l) => l.outcome === 'secondary_limited');
    expect(refused).toMatchObject({ caller: 'merge', op: 'PUT repos/:o/:r/pulls/:n/merge', status: 403, retryAfterSec: 30 });
  });

  it('records the caller that named itself instead of the door default (PAN-6698)', async () => {
    const { withGitHubCaller } = await import('../../../src/lib/github-quota/caller-context.js');
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(new Response(JSON.stringify({ state: 'open' }), { status: 200 }));

    await withGitHubCaller('close-out', () => getIssueState('eltmon', 'overdeck', 4264));

    expect((await readLedgerLines()).filter((l) => l.cost !== 0).map((l) => l.caller)).toEqual(['close-out']);
  });

  it('throws GitHubRateLimitedError and writes an app REST pause for a 403 with zero remaining', async () => {
    const { GitHubRateLimitedError } = await import('../../../src/lib/github-quota/pause-gate.js');
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(new Response('{"message":"API rate limit exceeded for installation ID 67890."}', {
        status: 403,
        headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 600) },
      }));

    await expect(getIssueState('eltmon', 'overdeck', 4264)).rejects.toBeInstanceOf(GitHubRateLimitedError);

    const { readFile } = await import('fs/promises');
    const { getGitHubQuotaDir } = await import('../../../src/lib/github-quota/ledger.js');
    const pauseFile = JSON.parse(await readFile(`${getGitHubQuotaDir()}/pause.json`, 'utf8'));
    expect(pauseFile.pauses['app:rest']).toMatchObject({ pool: 'app', bucket: 'rest', kind: 'primary', caller: 'lifecycle' });
    expect((await readLedgerLines()).filter((l) => l.cost !== 0).map((l) => l.outcome)).toEqual(['rate_limited']);
  });

  it('keeps the existing error for a non-rate-limit failure and records an error line', async () => {
    fetchMock
      .mockResolvedValueOnce(tokenResponse())
      .mockResolvedValueOnce(new Response('Not Found', { status: 404 }));

    await expect(getIssueState('eltmon', 'overdeck', 4264))
      .rejects.toThrow('GitHub API GET /repos/eltmon/overdeck/issues/4264 failed: 404 Not Found');
    expect((await readLedgerLines()).filter((l) => l.cost !== 0).map((l) => l.outcome)).toEqual(['error']);
  });
});

// PAN-4264 Work Item 5: one installation token serves every App call until
// 5 minutes before it expires.
describe('installation token cache (PAN-4264)', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 8, 27, 15, 0));
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string) => {
      if (url.endsWith('/access_tokens')) {
        const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
        return new Response(JSON.stringify({ token: 'token', expires_at: expiresAt }), { status: 201 });
      }
      return new Response(JSON.stringify({ state: 'open' }), { status: 200 });
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function mintCount(): number {
    return fetchMock.mock.calls.filter((call) => String(call[0]).endsWith('/access_tokens')).length;
  }

  it('mints one token for two App calls within its lifetime', async () => {
    await getIssueState('eltmon', 'overdeck', 1);
    await getIssueState('eltmon', 'overdeck', 2);
    expect(mintCount()).toBe(1);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('mints again 56 minutes after a 60-minute token was minted', async () => {
    await getIssueState('eltmon', 'overdeck', 1);
    await vi.advanceTimersByTimeAsync(54 * 60_000);
    await getIssueState('eltmon', 'overdeck', 2);
    expect(mintCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    await getIssueState('eltmon', 'overdeck', 3);
    expect(mintCount()).toBe(2);
  });
});

// PAN-5153 W1: one App, many installations. A token is minted and memoized
// per installation id; no id means the home installation (67890 here).
describe('per-installation tokens (PAN-5153)', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(Date.UTC(2026, 10, 11, 15, 0));
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (url: string) => {
      const id = /\/app\/installations\/(\d+)\/access_tokens$/.exec(url)?.[1] ?? 'unknown';
      const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
      return new Response(JSON.stringify({ token: `token-${id}`, expires_at: expiresAt }), { status: 201 });
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  function mintUrls(): string[] {
    return fetchMock.mock.calls.map((call) => String(call[0])).filter((url) => url.endsWith('/access_tokens'));
  }

  it('mints for the named installation, not the home one', async () => {
    await expect(getInstallationAccessToken('222')).resolves.toBe('token-222');
    expect(mintUrls()).toEqual(['https://api.github.com/app/installations/222/access_tokens']);
    expect(fetchMock.mock.calls[0][1]).toMatchObject({ method: 'POST' });
  });

  it('mints one token per distinct installation id', async () => {
    await getInstallationAccessToken('222');
    await getInstallationAccessToken('333');
    expect(mintUrls()).toEqual([
      'https://api.github.com/app/installations/222/access_tokens',
      'https://api.github.com/app/installations/333/access_tokens',
    ]);
  });

  it('reuses the memoized token for a repeated installation id', async () => {
    const first = await getInstallationAccessToken('222');
    const second = await getInstallationAccessToken('222');
    expect(second).toBe(first);
    expect(mintUrls()).toHaveLength(1);
  });

  it('mints for the home installation when no id is given', async () => {
    await expect(getInstallationAccessToken()).resolves.toBe('token-67890');
    expect(mintUrls()).toEqual(['https://api.github.com/app/installations/67890/access_tokens']);
  });
});

// PAN-5153 W3: App REST calls use the token of the installation that covers
// the repository; an uncovered repository gets no status and no workspace token.
describe('per-repository App tokens (PAN-5153)', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
    fetchMock.mockImplementation(async (input: unknown) => {
      const url = String(input);
      const minted = /\/app\/installations\/(\d+)\/access_tokens$/.exec(url);
      if (minted) {
        const expiresAt = new Date(Date.now() + 60 * 60_000).toISOString();
        return new Response(JSON.stringify({ token: `token-${minted[1]}`, expires_at: expiresAt }), { status: 201 });
      }
      if (url.endsWith('/repos/a/b/pulls/1')) {
        return new Response(JSON.stringify({
          state: 'open',
          mergeable: true,
          mergeable_state: 'clean',
          draft: false,
          head: { sha: 'abc123', ref: 'feature/x' },
          base: { ref: 'main' },
        }), { status: 200 });
      }
      if (url.endsWith('/repos/a/b/commits/abc123/status')) {
        return new Response(JSON.stringify({ state: 'success', statuses: [] }), { status: 200 });
      }
      if (url.includes('/repos/a/b/commits/abc123/check-runs')) {
        return new Response(JSON.stringify({ check_runs: [] }), { status: 200 });
      }
      return new Response('{}', { status: 201 });
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function authorizationFor(urlSuffix: string): string | undefined {
    const call = fetchMock.mock.calls.find((c) => String(c[0]).endsWith(urlSuffix));
    return (call?.[1] as RequestInit | undefined)?.headers
      ? ((call![1] as RequestInit).headers as Record<string, string>).Authorization
      : undefined;
  }

  it('sends the covering installation\'s token for a covered repository', async () => {
    repoLookupMock.mockResolvedValue('222');
    await getPullRequestState('a', 'b', 1);
    expect(repoLookupMock).toHaveBeenCalledWith('a', 'b');
    expect(authorizationFor('/repos/a/b/pulls/1')).toBe('token token-222');
  });

  it('sends the home installation\'s token when the App is not installed on the repository', async () => {
    repoLookupMock.mockResolvedValue(null);
    await getPullRequestState('a', 'b', 1);
    expect(authorizationFor('/repos/a/b/pulls/1')).toBe('token token-67890');
  });

  it('posts no commit status on an uncovered repository', async () => {
    repoLookupMock.mockResolvedValue(null);
    await reportCommitStatus('a', 'b', 'abc123', 'success', 'overdeck/test', 'ok');
    expect(fetchMock.mock.calls.some((c) => String(c[0]).includes('/repos/a/b/statuses/'))).toBe(false);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('posts the commit status with the covering installation\'s token', async () => {
    repoLookupMock.mockResolvedValue('222');
    await reportCommitStatus('a', 'b', 'abc123', 'success', 'overdeck/test', 'ok');
    expect(authorizationFor('/repos/a/b/statuses/abc123')).toBe('token token-222');
  });

  it('fails refreshWorkspaceToken with an FsError on an uncovered repository', async () => {
    resolveWorkspaceRemoteMock.mockResolvedValue({ owner: 'a', repo: 'b' });
    repoLookupMock.mockResolvedValue(null);
    const error = await Effect.runPromise(Effect.flip(refreshWorkspaceToken('/workspaces/feature-x')));
    expect(error._tag).toBe('FsError');
    expect(error.message).toBe('refreshWorkspaceToken failed for /workspaces/feature-x: GitHub App is not installed on a/b');
  });
});

describe('createIssueWithApp (PAN-5218)', () => {
  const fetchMock = vi.fn();

  beforeEach(() => {
    vi.stubGlobal('fetch', fetchMock);
    fetchMock.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function mintThen(response: Response) {
    fetchMock
      .mockResolvedValueOnce(new Response(JSON.stringify({ token: 'token', expires_at: '2026-06-10T00:00:00Z' }), { status: 201 }))
      .mockResolvedValueOnce(response);
  }

  it('POSTs the title and body to the repository issues endpoint and returns number and url', async () => {
    mintThen(new Response(JSON.stringify({ number: 77, html_url: 'https://github.com/o/r/issues/77' }), { status: 201 }));

    await expect(createIssueWithApp('o', 'r', { title: 'T', body: 'B' }))
      .resolves.toEqual({ number: 77, url: 'https://github.com/o/r/issues/77' });

    const calls = fetchMock.mock.calls.filter((call) => String(call[0]) === 'https://api.github.com/repos/o/r/issues');
    expect(calls).toHaveLength(1);
    const init = calls[0]![1] as RequestInit;
    expect(init.method).toBe('POST');
    expect(JSON.parse(String(init.body))).toEqual({ title: 'T', body: 'B' });
  });

  it('sends the assignees when given, so the created issue carries them', async () => {
    mintThen(new Response(JSON.stringify({ number: 78, html_url: 'https://github.com/o/r/issues/78' }), { status: 201 }));

    await createIssueWithApp('o', 'r', { title: 'T', body: 'B', assignees: ['eltmon'] });

    const call = fetchMock.mock.calls.find((c) => String(c[0]) === 'https://api.github.com/repos/o/r/issues')!;
    expect(JSON.parse(String((call[1] as RequestInit).body))).toEqual({ title: 'T', body: 'B', assignees: ['eltmon'] });
  });

  it('rejects a 403 with a message isIntegrationPermissionError recognises', async () => {
    mintThen(new Response('Resource not accessible by integration', { status: 403 }));

    const error = await createIssueWithApp('o', 'r', { title: 'T', body: 'B' }).catch((err: unknown) => err);
    expect(error).toBeInstanceOf(Error);
    expect(isIntegrationPermissionError((error as Error).message)).toBe(true);
  });
});
