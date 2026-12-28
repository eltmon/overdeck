/**
 * PAN-6887: the project tracker view and its GitHub offer, through the real route, guard, project
 * registry and git remotes. HOME and OVERDECK_HOME point at a temporary folder
 * before any module loads, so nothing here can read or write the real config.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { Effect, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const ctx = await vi.hoisted(async () => {
  const { mkdtempSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const path = await import('node:path');
  const keys = ['HOME', 'OVERDECK_HOME', 'OVERDECK_INTERNAL_TOKEN', 'LINEAR_API_KEY', 'GITHUB_TOKEN', 'GITHUB_REPOS', 'JIRA_API_TOKEN', 'JIRA_EMAIL', 'JIRA_BASE_URL'];
  const saved = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
  const home = mkdtempSync(path.join(tmpdir(), 'pan-6887-tracker-'));
  Object.assign(process.env, {
    HOME: home, OVERDECK_HOME: home, OVERDECK_INTERNAL_TOKEN: 'issue-tracker-internal-token',
    LINEAR_API_KEY: 'test', GITHUB_TOKEN: 'test', JIRA_API_TOKEN: 'test', JIRA_EMAIL: 'test@example.com',
  });
  delete process.env.GITHUB_REPOS;
  delete process.env.JIRA_BASE_URL;
  return { home, saved, polled: [] as unknown[], invalidateTracker: vi.fn(async (_tracker: string) => {}) };
});
vi.mock('../services/issue-service-singleton.js', () => ({
  getSharedIssueService: () => ({ getCachedTrackerIssues: () => ctx.polled, invalidateTracker: ctx.invalidateTracker }),
}));

import { createAccessToken, _settleAccessTokenWritesForTests } from '../../../lib/access-tokens.js';
import { invalidateProjectsConfigCache } from '../../../lib/projects.js';
import { connectPrefixOnlyProjectToGithub } from '../../../lib/projects/infer-tracker.js';
import { requiredScopeFor } from '../route-scopes.js';
import { projectIssuesRouteLayer } from '../routes/project-issues.js';
import { getGitHubConfig, initTrackerConfigCache } from '../services/tracker-config.js';

const CONFIG = join(ctx.home, 'projects.yaml');
const PATH = '/api/projects/dfai/issue-tracker';
let repoCount = 0;

/** A git repository whose origin is `origin`, or one without a remote. */
function repoWith(origin: string | null): string {
  repoCount += 1;
  const dir = join(ctx.home, `repo-${repoCount}`);
  mkdirSync(dir);
  execFileSync('git', ['init', '-q', dir]);
  if (origin) execFileSync('git', ['-C', dir, 'remote', 'add', 'origin', origin]);
  return dir;
}

/** Register the project `dfai` with exactly these projects.yaml lines. */
function register(lines: string[], origin: string | null = 'git@github.com:eltmon/dfai.git') {
  writeFileSync(CONFIG, ['projects:', '  dfai:', '    name: DFAI', `    path: ${repoWith(origin)}`, ...lines.map((line) => `    ${line}`), ''].join('\n'));
  invalidateProjectsConfigCache();
}

async function call(method: 'GET' | 'POST', scopes: string[], body?: unknown, path = PATH): Promise<{ status: number; json: unknown }> {
  const { token } = await createAccessToken({ name: 'caller', scopes: scopes as never, kind: 'token' });
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })).modify({ remoteAddress: Option.none() });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(projectIssuesRouteLayer),
    (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, request),
  )));
  return { status: response.status, json: JSON.parse(await HttpServerResponse.toWeb(response).text()) };
}

const view = async () => (await call('GET', ['read:state'])).json;

beforeEach(() => {
  ctx.polled = [];
  ctx.invalidateTracker.mockReset().mockResolvedValue(undefined);
});

afterAll(async () => {
  await _settleAccessTokenWritesForTests();
  for (const [key, value] of Object.entries(ctx.saved)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  }
  rmSync(ctx.home, { recursive: true, force: true });
});

describe('GET /api/projects/:projectKey/issue-tracker', () => {
  it('offers the GitHub origin of a prefix-only project without issues, and writes nothing', async () => {
    register(['issue_prefix: DFAI']);
    const before = readFileSync(CONFIG);
    expect(requiredScopeFor('GET', PATH)).toBe('read:state');
    expect(await call('GET', ['read:state'])).toEqual({ status: 200, json: { status: 'suggest-github', githubRepo: 'eltmon/dfai' } });
    expect(readFileSync(CONFIG).equals(before)).toBe(true);
  });

  it('makes no offer when an issue of the project was polled', async () => {
    register(['issue_prefix: DFAI']);
    ctx.polled = [{ identifier: 'OTHER-1' }];
    expect(await view()).toMatchObject({ status: 'suggest-github' });
    ctx.polled = [{ identifier: 'dfai-4' }];
    expect(await view()).toMatchObject({ status: 'ready', tracker: 'linear' });
  });

  it('makes no offer for an explicit tracker, a GitLab origin, no origin or a multi-repo root', async () => {
    const linear = { status: 'ready', tracker: 'linear', issuesUrl: 'https://linear.app' };
    register(['issue_prefix: DFAI', 'tracker: linear']);
    expect(await view()).toEqual(linear);
    register(['issue_prefix: DFAI'], 'git@gitlab.com:eltmon/dfai.git');
    expect(await view()).toEqual(linear);
    register(['issue_prefix: DFAI'], null);
    expect(await view()).toEqual(linear);
    register(['issue_prefix: DFAI', 'workspace:', '  type: polyrepo']);
    expect(await view()).toEqual(linear);
  });

  it('answers unsupported for GitLab, named by tracker or by gitlab_repo alone', async () => {
    register(['issue_prefix: DFAI', 'tracker: gitlab']);
    expect(await view()).toEqual({ status: 'unsupported', tracker: 'gitlab' });
    register(['gitlab_repo: eltmon/dfai']);
    expect(await view()).toEqual({ status: 'unsupported', tracker: 'gitlab' });
  });

  it('links to the issues of each tracker', async () => {
    register(['issue_prefix: DFAI', 'tracker: linear']);
    ctx.polled = [{ identifier: 'DFAI-1', url: 'https://linear.app/acme/issue/DFAI-1/x' }];
    expect(await view()).toEqual({ status: 'ready', tracker: 'linear', issuesUrl: 'https://linear.app/acme/team/DFAI/all' });
    register(['issue_prefix: DFAI', 'github_repo: eltmon/dfai']);
    expect(await view()).toEqual({ status: 'ready', tracker: 'github', issuesUrl: 'https://github.com/eltmon/dfai/issues' });
    register(['issue_prefix: DFAI', 'tracker: jira', 'jira:', '  site: https://acme.atlassian.net/']);
    expect(await view()).toEqual({ status: 'ready', tracker: 'jira', issuesUrl: 'https://acme.atlassian.net/browse/DFAI' });
  });

  it('names the tracker whose credentials are incomplete', async () => {
    register(['issue_prefix: DFAI', 'tracker: jira']);
    expect(await view()).toEqual({ status: 'unavailable', tracker: 'jira', reason: 'tracker-auth' });
  });

  it('answers 404 for an unknown project', async () => {
    register(['issue_prefix: DFAI']);
    expect(await call('GET', ['read:state'], undefined, '/api/projects/nope/issue-tracker')).toEqual({ status: 404, json: { error: 'unknown-project' } });
  });
});

describe('POST /api/projects/:projectKey/issue-tracker', () => {
  const connect = (githubRepo: unknown, scopes = ['approve']) => call('POST', scopes, { githubRepo });

  it('saves github_repo, polls the repository beside GITHUB_REPOS and answers the new view', async () => {
    register(['issue_prefix: DFAI']);
    writeFileSync(join(ctx.home, '.overdeck.env'), 'GITHUB_REPOS=eltmon/overdeck:PAN\n');
    await initTrackerConfigCache(); // the dashboard's start: it reads this file once
    // What the poller can read at the moment it is asked to poll (checkpoint CP-1).
    let reposAtPoll: unknown;
    ctx.invalidateTracker.mockImplementation(async () => { reposAtPoll = getGitHubConfig()?.repos; });

    expect(await connect('eltmon/dfai')).toEqual({
      status: 200, json: { status: 'ready', tracker: 'github', issuesUrl: 'https://github.com/eltmon/dfai/issues' },
    });
    expect(readFileSync(CONFIG, 'utf8')).toContain('github_repo: eltmon/dfai');
    expect(ctx.invalidateTracker.mock.calls).toEqual([['github']]);
    expect(reposAtPoll).toEqual([
      { owner: 'eltmon', repo: 'overdeck', prefix: 'PAN' },
      { owner: 'eltmon', repo: 'dfai', prefix: 'DFAI' },
    ]);
  });

  it('answers 200 and logs when the poll fails', async () => {
    register(['issue_prefix: DFAI']);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    ctx.invalidateTracker.mockRejectedValue(new Error('rate limited'));
    expect((await connect('eltmon/dfai')).status).toBe(200);
    expect(warn).toHaveBeenCalledWith('[project-issues] GitHub poll after connecting dfai failed:', 'rate limited');
    warn.mockRestore();
  });

  async function expectRefused(answer: { status: number; json?: unknown }, githubRepo: unknown, scopes?: string[]) {
    const before = readFileSync(CONFIG);
    expect(await connect(githubRepo, scopes)).toMatchObject(answer);
    expect(readFileSync(CONFIG).equals(before)).toBe(true);
    expect(ctx.invalidateTracker).not.toHaveBeenCalled();
  }

  it('refuses a repository that is not the origin', async () => {
    register(['issue_prefix: DFAI']);
    await expectRefused({ status: 409, json: { error: 'origin-changed' } }, 'eltmon/other');
    await expectRefused({ status: 400, json: { error: 'invalid-body' } }, 7);
  });

  it('refuses a project that gained a tracker after the dialog opened', async () => {
    register(['issue_prefix: DFAI', 'tracker: linear']);
    await expectRefused({ status: 409, json: { error: 'not-offered' } }, 'eltmon/dfai');
  });

  it('re-checks the entry under the lock, after the offer was computed', async () => {
    register(['issue_prefix: DFAI', 'tracker: linear']);
    const before = readFileSync(CONFIG);
    expect(await connectPrefixOnlyProjectToGithub('dfai', 'eltmon/dfai')).toBe(false);
    expect(readFileSync(CONFIG).equals(before)).toBe(true);
  });

  it('refuses a credential without approve', async () => {
    register(['issue_prefix: DFAI']);
    expect(requiredScopeFor('POST', PATH)).toBe('approve');
    await expectRefused({ status: 403 }, 'eltmon/dfai', ['read:state', 'tell', 'operate']);
  });
});
