/** PAN-6887: the create route of the Start an issue dialog (D11 and D12). */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../lib/access-tokens.js';
import { GitHubApiError } from '../../../lib/errors.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import type { ProjectConfig } from '../../../lib/projects.js';
import type { Issue, IssueTracker } from '../../../lib/tracker/interface.js';

const live = vi.hoisted(() => ({ createIssue: vi.fn(), addCreatedIssue: vi.fn() }));
vi.mock('../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../lib/projects.js')>()),
  getProjectSync: (key: string) => (key === 'proj' ? { name: 'Proj', path: '/repo', issue_prefix: 'PRJ' } : null),
}));
vi.mock('../services/project-tracker.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../services/project-tracker.js')>()),
  resolveProjectTracker: () => ({ ok: true, tracker: { name: 'github', createIssue: live.createIssue }, type: 'github', prefix: 'PRJ', team: null }),
}));
vi.mock('../services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ addCreatedIssue: live.addCreatedIssue }),
}));

import { requiredScopeFor } from '../route-scopes.js';
import { _resetDashboardSessionTokenForTests } from '../routes/dashboard-auth.js';
import { handleCreateProjectIssue, projectIssuesRouteLayer } from '../routes/project-issues.js';
import { createProjectIssue, type CreateProjectIssueDeps } from '../services/project-issues.js';

const PATH = '/api/projects/proj/issues';
const CREATED: Issue = {
  id: 'id-7', ref: '#7', title: 'T', description: '', state: 'open', labels: [],
  url: 'https://github.com/acme/app/issues/7', tracker: 'github', createdAt: 't', updatedAt: 't',
};

async function read(response: HttpServerResponse.HttpServerResponse): Promise<{ status: number; json: unknown }> {
  return { status: response.status, json: JSON.parse(await HttpServerResponse.toWeb(response).text()) };
}

describe('POST /api/projects/:projectKey/issues through the route and its guard', () => {
  const savedHome = process.env.OVERDECK_HOME;
  const savedToken = process.env.OVERDECK_INTERNAL_TOKEN;
  let home: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'pan-6887-create-'));
    process.env.OVERDECK_HOME = home;
    process.env.OVERDECK_INTERNAL_TOKEN = 'project-issues-internal-token';
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetAccessTokensForTests();
    live.createIssue.mockReset().mockImplementation(() => Effect.succeed(CREATED));
    live.addCreatedIssue.mockReset();
  });

  afterEach(async () => {
    await _settleAccessTokenWritesForTests();
    if (savedHome === undefined) delete process.env.OVERDECK_HOME; else process.env.OVERDECK_HOME = savedHome;
    if (savedToken === undefined) delete process.env.OVERDECK_INTERNAL_TOKEN; else process.env.OVERDECK_INTERNAL_TOKEN = savedToken;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetAccessTokensForTests();
    await rm(home, { recursive: true, force: true });
  });

  async function post(scopes: string[], body: string) {
    const { token } = await createAccessToken({ name: 'caller', scopes: scopes as never, kind: 'token' });
    const request = HttpServerRequest.fromWeb(new Request(`http://localhost${PATH}`, {
      method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body,
    })).modify({ remoteAddress: Option.none() });
    return read(await Effect.runPromise(Effect.scoped(Effect.flatMap(
      HttpRouter.toHttpEffect(projectIssuesRouteLayer),
      (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
    ))));
  }

  it('creates one issue and puts it in the issue service', async () => {
    expect(await post(['approve'], JSON.stringify({ title: '  New \n thing ', description: 'Body ' })))
      .toEqual({ status: 200, json: { issueId: 'PRJ-7', url: CREATED.url } });
    expect(live.createIssue.mock.calls).toEqual([[{ title: 'New thing', description: 'Body ' }]]);
    expect(live.addCreatedIssue.mock.calls).toEqual([[CREATED, 'PRJ-7']]);
  });

  it('refuses a credential without approve before the tracker is called', async () => {
    expect(requiredScopeFor('POST', PATH)).toBe('approve');
    expect((await post(['read:state', 'tell', 'operate'], JSON.stringify({ title: 'T' }))).status).toBe(403);
    expect(live.createIssue).not.toHaveBeenCalled();
  });

  it('answers invalid-body for text that is not JSON', async () => {
    expect(await post(['approve'], '{nope')).toEqual({ status: 400, json: { error: 'invalid-body' } });
    expect(live.createIssue).not.toHaveBeenCalled();
  });
});

describe('handleCreateProjectIssue', () => {
  afterEach(() => { vi.useRealTimers(); });

  function setup(createIssue: IssueTracker['createIssue'], overrides: Partial<CreateProjectIssueDeps> = {}) {
    const log = vi.fn();
    const addCreatedIssue = vi.fn();
    const create = vi.fn(createIssue);
    const deps: Partial<CreateProjectIssueDeps> = {
      getProject: (key) => (key === 'proj' ? ({ name: 'Proj', path: '/repo', issue_prefix: 'PRJ' } as ProjectConfig) : null),
      resolveTracker: () => ({ ok: true, tracker: { name: 'linear', createIssue: create } as unknown as IssueTracker, type: 'linear', prefix: 'PRJ', team: 'PRJ' }),
      addCreatedIssue, log, ...overrides,
    };
    const post = (body: unknown, key = 'proj') => handleCreateProjectIssue(key, body, (projectKey, input) => createProjectIssue(projectKey, input, deps));
    return { post, create, addCreatedIssue, log };
  }

  it('sends the Linear team and uses the identifier Linear returned', async () => {
    const { post, create } = setup(() => Effect.succeed({ ...CREATED, ref: 'PRJ-12', tracker: 'linear' }));
    expect(await read(await post({ title: 'T', description: '' }))).toEqual({ status: 200, json: { issueId: 'PRJ-12', url: CREATED.url } });
    expect(create.mock.calls).toEqual([[{ title: 'T', team: 'PRJ' }]]);
  });

  it('refuses bad input without calling the tracker', async () => {
    const { post, create } = setup(() => Effect.succeed(CREATED));
    const errorOf = async (body: unknown) => read(await post(body));
    expect(await errorOf(null)).toEqual({ status: 400, json: { error: 'invalid-body' } });
    expect(await errorOf([])).toEqual({ status: 400, json: { error: 'invalid-body' } });
    expect(await errorOf({ title: ' ' })).toEqual({ status: 400, json: { error: 'invalid-title' } });
    expect(await errorOf({ title: 'x'.repeat(257) })).toEqual({ status: 400, json: { error: 'invalid-title' } });
    expect(await errorOf({ title: 'T', description: 'x'.repeat(65_537) })).toEqual({ status: 400, json: { error: 'invalid-description' } });
    expect(await errorOf({ title: 'T', description: 4 })).toEqual({ status: 400, json: { error: 'invalid-description' } });
    expect(create).not.toHaveBeenCalled();
    expect((await post({ title: 'x'.repeat(256), description: 'x'.repeat(65_536) })).status).toBe(200);
  });

  it('answers 404 for an unknown project and 409 with the reason for an unusable tracker', async () => {
    const { post } = setup(() => Effect.succeed(CREATED));
    expect(await read(await post({ title: 'T' }, 'nope'))).toEqual({ status: 404, json: { error: 'unknown-project' } });
    const gitlab = setup(() => Effect.succeed(CREATED), { resolveTracker: () => ({ ok: false, reason: 'unsupported-tracker' }) });
    expect(await read(await gitlab.post({ title: 'T' }))).toEqual({ status: 409, json: { error: 'unsupported-tracker' } });
    expect(gitlab.create).not.toHaveBeenCalled();
  });

  it('answers 502 for a tracker 422 and logs the outcome without the issue text', async () => {
    const { post, addCreatedIssue, log } = setup(() => Effect.fail(new GitHubApiError({ operation: 'createIssue', status: 422, message: 'bad SECRET-TITLE' })));
    expect(await read(await post({ title: 'SECRET-TITLE', description: 'SECRET-BODY' })))
      .toEqual({ status: 502, json: { error: 'create-failed', message: 'bad SECRET-TITLE' } });
    expect(log.mock.calls).toEqual([['[project-issues] create failed for proj: definitive']]);
    expect(addCreatedIssue).not.toHaveBeenCalled();
  });

  it('answers 504 after 30 seconds without an answer, after one create call', async () => {
    vi.useFakeTimers();
    const { post, create, addCreatedIssue, log } = setup(() => Effect.never);
    const pending = post({ title: 'T' });
    await vi.advanceTimersByTimeAsync(30_000);
    const response = await pending;
    vi.useRealTimers();
    expect(await read(response)).toMatchObject({ status: 504, json: { error: 'create-uncertain' } });
    expect(create).toHaveBeenCalledTimes(1);
    expect(addCreatedIssue).not.toHaveBeenCalled();
    expect(log.mock.calls).toEqual([['[project-issues] create failed for proj: uncertain']]);
  });
});
