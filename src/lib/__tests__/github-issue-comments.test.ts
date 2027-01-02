import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  githubApi: vi.fn(),
  githubApiAllPages: vi.fn(),
  loadGitHubAppConfig: vi.fn(),
}));

vi.mock('../github-app.js', () => ({ githubApi: mocks.githubApi, githubApiAllPages: mocks.githubApiAllPages }));
vi.mock('../github-app-auth.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../github-app-auth.js')>()),
  loadGitHubAppConfig: mocks.loadGitHubAppConfig,
  generateAppJwt: () => 'app-jwt',
}));

import { GitHubRequestTimeoutError } from '../github-app-auth.js';
import {
  addReaction,
  createIssueComment,
  findAppIssueComment,
  GitHubIssueApiError,
  readIssueComment,
  readIssueRequest,
  repoInstallationAccess,
  repoPermission,
  deleteIssueComment,
  deleteReviewComment,
  updateIssueComment,
} from '../github-issue-comments.js';
import { GitHubQuotaPausedError, GitHubRateLimitedError } from '../github-quota/pause-gate.js';

const PAUSE = { pool: 'app', bucket: 'rest', kind: 'primary', until: '2026-12-15T12:00:00Z' } as ConstructorParameters<typeof GitHubQuotaPausedError>[0];
const MARKER = '<!-- overdeck:status:1 -->';
const BOT = 'overdeck-agent[bot]';

/** The error `githubApi` throws for an HTTP status. */
const refusal = (status: number, text = 'x') => new Error(`GitHub API POST /repos/acme/web/issues/42/comments failed: ${status} ${text}`);

const caught = async (work: Promise<unknown>): Promise<GitHubIssueApiError> => {
  const error = await work.then(() => null, (reason: unknown) => reason);
  expect(error).toBeInstanceOf(GitHubIssueApiError);
  return error as GitHubIssueApiError;
};

beforeEach(() => {
  mocks.githubApi.mockReset();
  mocks.githubApiAllPages.mockReset();
  mocks.loadGitHubAppConfig.mockReset().mockReturnValue({ appId: '1', installationId: '2', privateKey: 'key' });
});
afterEach(() => vi.unstubAllGlobals());

describe('issue comments', () => {
  it('creates a comment and returns its id', async () => {
    mocks.githubApi.mockResolvedValue({ id: 91 });
    await expect(createIssueComment('acme', 'web', 42, 'hello')).resolves.toBe(91);
    expect(mocks.githubApi).toHaveBeenCalledWith('/repos/acme/web/issues/42/comments', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"body":"hello"}' });
  });

  it('edits a comment by id', async () => {
    mocks.githubApi.mockResolvedValue({ id: 91 });
    await updateIssueComment('acme', 'web', 91, 'changed');
    expect(mocks.githubApi).toHaveBeenCalledWith('/repos/acme/web/issues/comments/91', { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: '{"body":"changed"}' });
  });

  it('reacts on an issue, a comment and a review comment, and rejects what GitHub refuses (PAN-8485)', async () => {
    mocks.githubApi.mockResolvedValue({ id: 1 });
    await addReaction('acme', 'web', { kind: 'issue', id: 42 }, 'eyes');
    await addReaction('acme', 'web', { kind: 'comment', id: 91 }, '+1');
    await addReaction('acme', 'web', { kind: 'review-comment', id: 92 }, 'eyes');
    expect(mocks.githubApi.mock.calls.map(([path, { method, body }]) => [method, path, body])).toEqual([
      ['POST', '/repos/acme/web/issues/42/reactions', '{"content":"eyes"}'],
      ['POST', '/repos/acme/web/issues/comments/91/reactions', '{"content":"+1"}'],
      ['POST', '/repos/acme/web/pulls/comments/92/reactions', '{"content":"eyes"}'],
    ]);
    mocks.githubApi.mockRejectedValue(refusal(403));
    expect(await caught(addReaction('acme', 'web', { kind: 'issue', id: 42 }, 'eyes'))).toMatchObject({ kind: 'refused', status: 403 });
  });

  it('deletes a comment of each kind by id (PAN-8484)', async () => {
    mocks.githubApi.mockResolvedValue(undefined);
    await deleteIssueComment('acme', 'web', 91);
    await deleteReviewComment('acme', 'web', 92);
    expect(mocks.githubApi.mock.calls).toEqual([
      ['/repos/acme/web/issues/comments/91', { method: 'DELETE' }], ['/repos/acme/web/pulls/comments/92', { method: 'DELETE' }],
    ]);
  });

  it('finds the App’s marker comment past the first page, and only one the App wrote', async () => {
    const page = Array.from({ length: 100 }, (_, i) => ({ id: i + 1, body: 'chat', user: { login: 'alice' } }));
    const quoted = { id: 101, body: `> ${MARKER}`, user: { login: BOT } };
    const copied = { id: 102, body: `${MARKER}\nfake`, user: { login: 'mallory' } };
    const gone = { id: 103, body: null, user: null };
    mocks.githubApiAllPages.mockResolvedValue([...page, quoted, copied, gone, { id: 104, body: `${MARKER}\nstatus`, user: { login: BOT } }]);
    await expect(findAppIssueComment('acme', 'web', 42, MARKER, BOT)).resolves.toBe(104);

    mocks.githubApiAllPages.mockResolvedValue([...page, quoted, copied, gone]);
    await expect(findAppIssueComment('acme', 'web', 42, MARKER, BOT)).resolves.toBeNull();
  });
});

describe('a request as it is now', () => {
  it('reads a comment and an issue', async () => {
    mocks.githubApi.mockResolvedValueOnce({ id: 91, body: 'hello' }).mockResolvedValueOnce({ body: null, state: 'closed', assignees: [{ login: 'alice' }] });
    await expect(readIssueComment('acme', 'web', 91)).resolves.toEqual({ body: 'hello' });
    await expect(readIssueRequest('acme', 'web', 42)).resolves.toEqual({ body: '', state: 'closed', assignees: ['alice'] });
    expect(mocks.githubApi.mock.calls).toEqual([['/repos/acme/web/issues/comments/91'], ['/repos/acme/web/issues/42']]);
  });

  it.each([404, 410])('answers null for a deleted one (%i), and rejects when GitHub gives no answer', async (status) => {
    mocks.githubApi.mockRejectedValueOnce(refusal(status)).mockRejectedValueOnce(refusal(status)).mockRejectedValue(refusal(502));
    await expect(readIssueComment('acme', 'web', 91)).resolves.toBeNull();
    await expect(readIssueRequest('acme', 'web', 42)).resolves.toBeNull();
    expect((await caught(readIssueComment('acme', 'web', 91))).kind).toBe('transient');
  });
});

describe('repoPermission', () => {
  it.each([
    ['admin', 'admin'],
    ['write', 'write'],
    ['read', 'read'],
    ['none', 'none'],
    ['owner-of-everything', 'none'],
    [undefined, 'none'],
  ])('reads %s as %s', async (permission, expected) => {
    mocks.githubApi.mockResolvedValue({ permission });
    await expect(repoPermission('acme', 'web', 'alice')).resolves.toBe(expected);
  });

  it('answers none for a 404 and encodes the login', async () => {
    mocks.githubApi.mockRejectedValue(refusal(404));
    await expect(repoPermission('acme', 'web', 'a/b')).resolves.toBe('none');
    expect(mocks.githubApi).toHaveBeenCalledWith('/repos/acme/web/collaborators/a%2Fb/permission');
  });

  it('rejects when access cannot be read', async () => {
    mocks.githubApi.mockRejectedValue(refusal(502));
    expect((await caught(repoPermission('acme', 'web', 'alice'))).kind).toBe('transient');
  });
});

describe('failures', () => {
  it.each([
    ['a 500', refusal(500), 'transient'],
    ['a 502 without text', refusal(502, ''), 'transient'],
    ['a 429', refusal(429), 'transient'],
    ['a timeout', new GitHubRequestTimeoutError('POST x', 30_000), 'transient'],
    ['a quota pause', new GitHubQuotaPausedError(PAUSE), 'transient'],
    ['a rate limit', new GitHubRateLimitedError(PAUSE), 'transient'],
    ['a network error', new TypeError('fetch failed'), 'transient'],
    ['a 404', refusal(404), 'not_found'],
    ['a 401', refusal(401), 'refused'],
    ['a 403', refusal(403), 'refused'],
    ['a 410', refusal(410), 'refused'],
    ['a 422', refusal(422), 'refused'],
  ])('reads %s', async (_name, error, kind) => {
    mocks.githubApi.mockRejectedValue(error);
    expect((await caught(createIssueComment('acme', 'web', 42, 'hello'))).kind).toBe(kind);
  });

  it('keeps GitHub’s answer out of the message', async () => {
    const secret = ['ghs', 'notARealToken123'].join('_');
    mocks.githubApi.mockRejectedValue(refusal(422, `{"message":"${secret}"}`));
    const error = await caught(createIssueComment('acme', 'web', 42, 'hello'));
    expect(error.message).toBe('GitHub comment create failed: 422');
    expect(JSON.stringify([error, error.stack, error.cause ?? null])).not.toContain(secret);
  });
});

describe('repoInstallationAccess', () => {
  const answer = (status: number, body: unknown) => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => new Response(JSON.stringify(body), { status }));
    vi.stubGlobal('fetch', fetchMock);
    return fetchMock;
  };

  it('reads the granted permissions and events with the App JWT', async () => {
    const fetchMock = answer(200, { id: 9001, permissions: { issues: 'write' }, events: ['issues'] });
    await expect(repoInstallationAccess('acme', 'web')).resolves.toEqual({ permissions: { issues: 'write' }, events: ['issues'] });
    expect(fetchMock.mock.calls[0]![0]).toBe('https://api.github.com/repos/acme/web/installation');
    expect(fetchMock.mock.calls[0]![1]!.headers).toMatchObject({ Authorization: 'Bearer app-jwt' });
  });

  it('answers null without an App or without an installation', async () => {
    answer(404, { message: 'Not Found' });
    await expect(repoInstallationAccess('acme', 'web')).resolves.toBeNull();
    mocks.loadGitHubAppConfig.mockReturnValue(null);
    await expect(repoInstallationAccess('acme', 'web')).resolves.toBeNull();
  });

  it('rejects on any other answer', async () => {
    answer(401, { message: 'Bad credentials' });
    expect((await caught(repoInstallationAccess('acme', 'web'))).kind).toBe('refused');
    vi.stubGlobal('fetch', vi.fn(async () => Promise.reject(new TypeError('fetch failed'))));
    expect((await caught(repoInstallationAccess('acme', 'web'))).kind).toBe('transient');
  });
});
