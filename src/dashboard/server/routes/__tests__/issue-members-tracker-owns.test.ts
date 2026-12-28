/**
 * PAN-6979: the members response says when the tracker's own workflow owns a
 * gathered ticket's status, so the page never promises a close Overdeck will
 * not make.
 */
import { describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import type { ProjectConfig } from '../../../../lib/projects.js';
import type { ResolvedIssueMember } from '../../../../lib/workspace-manager/issue-members.js';
import type { DashboardCredential } from '../dashboard-auth.js';
import { createIssueMembersRouteLayer, type IssueMembersRouteDeps } from '../issue-members.js';
import type { MemberStatusReaders } from '../issue-members-status.js';

const tracker = vi.hoisted(() => ({ type: 'jira' }));
vi.mock('../../../../lib/tracker-utils.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/tracker-utils.js')>()),
  resolveTrackerType: () => tracker.type,
}));

// PAN-7807: the owner of the status is a fact of the prefix, read from the registry.
const registry = vi.hoisted(() => ({ projects: {} as Record<string, ProjectConfig> }));
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  loadProjectsConfigSync: () => registry,
}));

const operator: DashboardCredential = { kind: 'internal-token' };

function member(key: string, isHome: boolean, adopted: boolean): ResolvedIssueMember {
  const config = { name: key, path: `/repos/${key}` } as ProjectConfig;
  return {
    key, isHome, config, checkout: config.path,
    entry: {
      key, repository: `github:acme/${key}`, defaultBranch: 'main', targetBranch: 'main', state: 'ready', baseSha: `base-${key}`,
      ...(adopted ? { branch: `${key}-work`, adopted: { url: `https://github.com/acme/${key}/pull/3`, number: 3, headSha: 'h', adoptedAt: '2026-12-23T00:00:00Z' } } : {}),
    } as ResolvedIssueMember['entry'],
  };
}

const readers: MemberStatusReaders = {
  compare: async () => ({ base: 'b', head: 'h', files: 0, additions: 0, deletions: 0 }),
  memberPrFacts: async (_issueId, members) => members.map((m) => ({ key: m.key, pr: null })),
  bookReleases: () => [],
  planReleases: () => ({ waits: [], pinned: new Set<string>() }),
  releaseState: () => undefined,
};

function deps(members: ResolvedIssueMember[]): IssueMembersRouteDeps {
  return {
    credential: () => operator,
    rejectMutation: () => null,
    projectConfig: (key) => members.find((m) => m.key === key)?.config ?? null,
    resolveHome: () => ({ key: members[0]!.key, config: members[0]!.config }),
    resolveMembers: () => members,
    mergeSet: () => null,
    readHead: async (_issueId, key) => `head-${key}`,
    attach: vi.fn(),
    adopt: vi.fn(),
    detach: vi.fn(),
    callerIssue: () => null,
    conversationProject: () => null,
    bookMemberKeys: () => new Set(),
    status: readers,
  } as unknown as IssueMembersRouteDeps;
}

async function read(members: ResolvedIssueMember[]) {
  const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/issues/SVC-42/members'));
  const response = await Effect.runPromise(Effect.scoped(
    Effect.flatMap(HttpRouter.toHttpEffect(createIssueMembersRouteLayer(deps(members))), (app) =>
      Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
  ));
  const body = (response.body as { body?: Uint8Array }).body;
  return JSON.parse(new TextDecoder().decode(body)) as Record<string, unknown>;
}

describe('GET /api/issues/:id/members trackerOwnsStatus (PAN-6979)', () => {
  it('is true for a gathered Jira ticket', async () => {
    tracker.type = 'jira';
    expect((await read([member('api', true, true), member('web', false, true)])).trackerOwnsStatus).toBe(true);
  });

  it('is false for a gathered GitHub issue and for a Jira ticket with no adopted member', async () => {
    tracker.type = 'github';
    expect((await read([member('api', true, true), member('web', false, true)])).trackerOwnsStatus).toBe(false);
    tracker.type = 'jira';
    expect((await read([member('api', true, false), member('web', false, false)])).trackerOwnsStatus).toBe(false);
  });

  // PAN-7108 review blocker 2 (case B): an ordinary kept ticket with no
  // membership record at all must still say so, or the workspace page's
  // footnote promises the exact close the status_owner setting forbids.
  it('is true for the early return (no membership record) when the project is status_owner: tracker', async () => {
    tracker.type = 'jira';
    const homeConfig = { name: 'home', path: '/repos/home', issue_prefix: 'SVC', status_owner: 'tracker' } as ProjectConfig;
    registry.projects = { home: homeConfig };
    const noMembersDeps = {
      credential: () => operator,
      rejectMutation: () => null,
      projectConfig: () => null,
      resolveHome: () => ({ key: 'home', config: homeConfig }),
      resolveMembers: () => null,
      mergeSet: () => null,
      readHead: async () => null,
      attach: vi.fn(),
      adopt: vi.fn(),
      detach: vi.fn(),
      callerIssue: () => null,
      conversationProject: () => null,
      bookMemberKeys: () => new Set(),
      status: readers,
    } as unknown as IssueMembersRouteDeps;

    const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/issues/SVC-42/members'));
    const response = await Effect.runPromise(Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(createIssueMembersRouteLayer(noMembersDeps)), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ));
    const body = JSON.parse(new TextDecoder().decode((response.body as { body?: Uint8Array }).body)) as Record<string, unknown>;

    expect(body.trackerOwnsStatus).toBe(true);
    expect(body.members).toEqual([]);
  });

  it('is false for the early return when the project has no status_owner setting', async () => {
    tracker.type = 'jira';
    const homeConfig = { name: 'home', path: '/repos/home', issue_prefix: 'SVC' } as ProjectConfig;
    registry.projects = { home: homeConfig };
    const noMembersDeps = {
      credential: () => operator,
      rejectMutation: () => null,
      projectConfig: () => null,
      resolveHome: () => ({ key: 'home', config: homeConfig }),
      resolveMembers: () => null,
      mergeSet: () => null,
      readHead: async () => null,
      attach: vi.fn(),
      adopt: vi.fn(),
      detach: vi.fn(),
      callerIssue: () => null,
      conversationProject: () => null,
      bookMemberKeys: () => new Set(),
      status: readers,
    } as unknown as IssueMembersRouteDeps;

    const request = HttpServerRequest.fromWeb(new Request('http://localhost/api/issues/SVC-42/members'));
    const response = await Effect.runPromise(Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(createIssueMembersRouteLayer(noMembersDeps)), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ));
    const body = JSON.parse(new TextDecoder().decode((response.body as { body?: Uint8Array }).body)) as Record<string, unknown>;

    expect(body.trackerOwnsStatus).toBe(false);
  });
});
