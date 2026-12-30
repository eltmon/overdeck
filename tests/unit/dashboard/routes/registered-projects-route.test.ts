import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import { describe, expect, it, vi } from 'vitest';

const projectsMocks = vi.hoisted(() => ({
  listProjectsSync: vi.fn(() => [
    {
      key: 'queryable',
      config: {
        name: 'Queryable Project',
        path: '/queryable',
        issue_prefix: 'QUE',
        github_repo: 'owner/queryable',
        linear_project: 'linear-queryable',
      },
    },
    {
      key: 'unqueryable',
      config: {
        name: 'Unqueryable Project',
        path: '/unqueryable',
      },
    },
    {
      key: 'linear-with-repo',
      config: {
        name: 'Linear With Repo',
        path: '/lwr',
        issue_prefix: 'LWR',
        tracker: 'linear',
        github_repo: 'owner/lwr',
      },
    },
    {
      key: 'gitlab-owned',
      config: {
        name: 'GitLab Owned',
        path: '/glo',
        gitlab_repo: 'eltmon/glo',
        owner: 'mindyournow',
      },
    },
  ]),
  getIssuePrefix: vi.fn((config: { issue_prefix?: string }) => config.issue_prefix),
}));

vi.mock('../../../../src/lib/projects.js', () => projectsMocks);

import { metaRouteLayer } from '../../../../src/dashboard/server/routes/misc/meta.js';

async function requestRegisteredProjects(): Promise<{ status: number; body: unknown }> {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/registered-projects'));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(metaRouteLayer), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) };
}

describe('GET /api/registered-projects', () => {
  it('returns 500 when the project registry cannot be read', async () => {
    projectsMocks.listProjectsSync.mockImplementationOnce(() => {
      throw new Error('projects.yaml is temporarily unreadable');
    });

    await expect(requestRegisteredProjects()).resolves.toEqual({
      status: 500,
      body: { error: 'Failed to list projects: projects.yaml is temporarily unreadable' },
    });
  });

  it('adds membershipQueryable and tracker without removing existing project fields', async () => {
    await expect(requestRegisteredProjects()).resolves.toEqual({
      status: 200,
      body: [
        {
          key: 'queryable',
          name: 'Queryable Project',
          path: '/queryable',
          linearTeam: 'QUE',
          issuePrefixes: ['QUE'],
          membershipQueryable: true,
          githubRepo: 'owner/queryable',
          issuesRepo: null,
          gitlabRepo: null,
          owner: null,
          tracker: 'github',
          issueTracker: 'github',
          linearProject: 'linear-queryable',
        },
        {
          key: 'unqueryable',
          name: 'Unqueryable Project',
          path: '/unqueryable',
          linearTeam: null,
          issuePrefixes: ['UNQUERYABLE'],
          membershipQueryable: false,
          githubRepo: null,
          issuesRepo: null,
          gitlabRepo: null,
          owner: null,
          tracker: null,
          issueTracker: null,
          linearProject: null,
        },
        {
          key: 'linear-with-repo',
          name: 'Linear With Repo',
          path: '/lwr',
          linearTeam: 'LWR',
          issuePrefixes: ['LWR'],
          membershipQueryable: true,
          githubRepo: 'owner/lwr',
          issuesRepo: null,
          gitlabRepo: null,
          owner: null,
          tracker: 'linear',
          issueTracker: 'github',
          linearProject: null,
          trackerConflict: expect.stringContaining('linear-with-repo names Linear as its tracker'),
        },
        {
          key: 'gitlab-owned',
          name: 'GitLab Owned',
          path: '/glo',
          linearTeam: null,
          issuePrefixes: ['GITLABOWNED'],
          membershipQueryable: false,
          githubRepo: null,
          issuesRepo: null,
          gitlabRepo: 'eltmon/glo',
          owner: 'mindyournow',
          tracker: 'gitlab',
          issueTracker: null,
          linearProject: null,
        },
      ],
    });
  });

  it('names the contradiction only for a project that says Linear while its issues are read from GitHub (PAN-7293)', async () => {
    const config = { name: 'App', path: '/a', issue_prefix: 'LIN', tracker: 'linear', github_repo: 'acme/app' };
    projectsMocks.listProjectsSync.mockReturnValueOnce([
      { key: 'app', config }, { key: 'settled', config: { ...config, status_owner: 'tracker' } },
    ] as never);

    const { body } = await requestRegisteredProjects();
    expect((body as Array<{ trackerConflict?: string }>).map((project) => project.trackerConflict)).toEqual([expect.stringContaining('app names Linear as its tracker'), undefined]);
  });

  it('says which project stays on this computer, and only for push_policy never (PAN-8021)', async () => {
    projectsMocks.listProjectsSync.mockReturnValueOnce([
      { key: 'here', config: { name: 'Here', path: '/h', push_policy: 'never' } },
      { key: 'mine', config: { name: 'Mine', path: '/m', push_policy: 'operator' } },
    ] as never);

    const { body } = await requestRegisteredProjects();
    expect((body as Array<{ staysLocal?: boolean }>).map((project) => project.staysLocal)).toEqual([true, undefined]);
  });

  it('lists every prefix once in upper case, else the one derived from the key (PAN-6887)', async () => {
    projectsMocks.listProjectsSync.mockReturnValueOnce([
      { key: 'overdeck', config: { name: 'Overdeck', path: '/o', issue_prefix: 'PAN', issue_prefixes: ['pan', 'OPS', ' '] } },
      { key: 'my-app', config: { name: 'My App', path: '/m' } },
    ] as never);

    const { body } = await requestRegisteredProjects();
    expect((body as Array<{ issuePrefixes: string[] }>).map((project) => project.issuePrefixes)).toEqual([['PAN', 'OPS'], ['MYAPP']]);
  });
});
