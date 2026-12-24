import { describe, expect, it, vi } from 'vitest';
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import type { ProjectConfig } from '../../../../lib/projects.js';
import { IncompleteMembershipError, type ResolvedIssueMember } from '../../../../lib/workspace-manager/issue-members.js';
import { MemberAttachError, type AttachResult } from '../../../../lib/workspace-manager/member-attach.js';
import { MemberAdoptError, missingHomePickRefusal, type AdoptResult } from '../../../../lib/workspace-manager/member-adopt.js';
import { ISOLATED_FENCED, isolatedAgentFence, type IsolatedFenceDeps } from '../../isolated-agent-fence.js';
import { requiredScopeFor } from '../../route-scopes.js';
import type { DashboardCredential } from '../dashboard-auth.js';
import { createIssueMembersRouteLayer, membersMutationCaller, type IssueMembersRouteDeps } from '../issue-members.js';

const CREDENTIAL_HEADER = 'x-test-credential';

const projects: Record<string, ProjectConfig> = {
  web: { name: 'web', path: '/repos/web' } as ProjectConfig,
  service: { name: 'service', path: '/repos/service' } as ProjectConfig,
  deploy: { name: 'deploy', path: '/repos/deploy' } as ProjectConfig,
};

function member(key: string, isHome: boolean, extra: Partial<ResolvedIssueMember['entry']> = {}): ResolvedIssueMember {
  return {
    key,
    isHome,
    config: projects[key]!,
    checkout: projects[key]!.path,
    entry: { key, repository: `github:acme/${key}`, defaultBranch: 'main', targetBranch: 'main', state: 'ready', baseSha: `base-${key}`, ...extra },
  };
}

const attachResult: AttachResult = { issueId: 'WEB-1', home: 'web', dryRun: false, members: [], steps: ['attached service'] };

const adoptResult: AdoptResult = { issueId: 'WEB-1', home: 'web', dryRun: false, members: [], steps: ['adopted service'] };

function fakeDeps(overrides: Partial<IssueMembersRouteDeps> = {}): IssueMembersRouteDeps & { attach: ReturnType<typeof vi.fn>; adopt: ReturnType<typeof vi.fn> } {
  const deps: IssueMembersRouteDeps = {
    credential: (request) => {
      const raw = request.headers[CREDENTIAL_HEADER];
      return typeof raw === 'string' ? JSON.parse(raw) as DashboardCredential : null;
    },
    rejectMutation: () => null,
    projectConfig: (key) => projects[key] ?? null,
    resolveHome: () => ({ key: 'web', config: projects.web! }),
    resolveMembers: (issueId) => (issueId === 'WEB-1' ? [member('web', true), member('service', false, { state: 'preparing', baseSha: undefined })] : null),
    mergeSet: () => ({ repos: [{ repoKey: 'web', artifactUrl: 'https://github.com/acme/web/pull/7' }] }) as never,
    readHead: async (_issueId, key) => (key === 'web' ? 'head-web' : null),
    attach: vi.fn(async () => attachResult),
    adopt: vi.fn(async () => adoptResult),
    detach: vi.fn(async () => ({ issueId: 'WEB-1', home: 'web', removed: 'service', steps: [] })),
    callerIssue: (agentId) => (agentId === 'agent-web-1' ? 'WEB-1' : agentId === 'agent-web-2' ? 'WEB-2' : null),
    conversationProject: (name) => (name === 'web-chat' ? 'web' : name === 'deploy-chat' ? 'deploy' : null),
    bookMemberKeys: () => new Set(['service']),
    ...overrides,
  };
  return deps as IssueMembersRouteDeps & { attach: ReturnType<typeof vi.fn>; adopt: ReturnType<typeof vi.fn> };
}

const operator: DashboardCredential = { kind: 'internal-token' };
function token(agentId: string, agentKind: 'agent' | 'conversation', role?: string): DashboardCredential {
  return { kind: 'token', tokenId: 't1', scopes: ['read:state', 'tell', 'operate'], agentId, agentKind, ...(role ? { role } : {}) };
}
const workAgent = token('agent-web-1', 'agent', 'work');

async function call(deps: IssueMembersRouteDeps, method: string, path: string, credential: DashboardCredential | null, body?: unknown) {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (credential) headers[CREDENTIAL_HEADER] = JSON.stringify(credential);
  const init: RequestInit = { method, headers };
  if (body !== undefined) init.body = JSON.stringify(body);
  const request = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(
      Effect.flatMap(HttpRouter.toHttpEffect(createIssueMembersRouteLayer(deps)), (app) =>
        Effect.provideService(app, HttpServerRequest.HttpServerRequest, request)),
    ),
  );
  const responseBody = response.body as { body?: Uint8Array } | null;
  const text = responseBody?.body ? new TextDecoder().decode(responseBody.body) : '{}';
  return { status: response.status, body: JSON.parse(text) as Record<string, unknown> };
}

describe('POST /api/issues/:id/members intent adopt (PAN-6983)', () => {
  const picks = [{ project: 'web', pr: 7 }, { project: 'service', pr: 12 }];

  it('lets the operator and the home conversation adopt, and passes the picks to the door', async () => {
    const deps = fakeDeps();
    expect(await call(deps, 'POST', '/api/issues/web-1/members', operator, { intent: 'adopt', picks, dryRun: true })).toEqual({ status: 200, body: adoptResult });
    const [issueId, passed, options] = deps.adopt.mock.calls[0]! as [string, unknown, { dryRun: boolean; authorize: (key: string) => boolean }];
    expect(issueId).toBe('WEB-1');
    expect(passed).toEqual(picks);
    expect(options.dryRun).toBe(true);
    expect(options.authorize('deploy')).toBe(true);

    expect((await call(deps, 'POST', '/api/issues/WEB-1/members', token('web-chat', 'conversation', 'conversation'), { intent: 'adopt', picks })).status).toBe(200);
    expect(deps.attach).not.toHaveBeenCalled();
  });

  it('refuses the Flywheel, an isolated agent and another project\'s conversation before the door', async () => {
    const deps = fakeDeps();
    const flywheel = await call(deps, 'POST', '/api/issues/WEB-1/members', token('flywheel', 'conversation', 'flywheel'), { intent: 'adopt', picks });
    expect(flywheel.status).toBe(403);
    expect(String(flywheel.body.error)).toContain('Flywheel');
    expect((await call(deps, 'POST', '/api/issues/WEB-1/members', workAgent, { intent: 'adopt', picks })).status).toBe(403);
    expect((await call(deps, 'POST', '/api/issues/WEB-1/members', token('deploy-chat', 'conversation', 'conversation'), { intent: 'adopt', picks })).status).toBe(403);
    expect(deps.adopt).not.toHaveBeenCalled();
  });

  it('answers 400 for a malformed pick or an unregistered key and 409 for a door refusal', async () => {
    const deps = fakeDeps({ adopt: vi.fn(async () => { throw new MemberAdoptError('web', missingHomePickRefusal('WEB-1', 'web')); }) });
    for (const bad of [[], [{ project: 'web' }], [{ project: 'web', pr: 0 }], [{ project: 'web', pr: '7' }], 'web#7']) {
      expect((await call(deps, 'POST', '/api/issues/WEB-1/members', operator, { intent: 'adopt', picks: bad })).status).toBe(400);
    }
    expect((await call(deps, 'POST', '/api/issues/WEB-1/members', operator, { intent: 'adopt', picks: [{ project: 'nope', pr: 1 }] })).status).toBe(400);
    expect((await call(deps, 'POST', '/api/issues/WEB-1/members', operator, { intent: 'adopt', picks, dryRun: 'yes' })).status).toBe(400);
    expect(deps.adopt).not.toHaveBeenCalled();

    const refused = await call(deps, 'POST', '/api/issues/WEB-1/members', operator, { intent: 'adopt', picks: [{ project: 'service', pr: 12 }] });
    expect(refused.status).toBe(409);
    expect(refused.body).toMatchObject({ key: 'web' });
    expect(String(refused.body.error)).toContain("WEB-1's home project web has no PR picked. Overdeck needs the home to deliver a PR: pick the home's PR, or open one in web first.");
  });
});

describe('POST /api/issues/:id/members (PAN-6944)', () => {
  it('unauthorized key rejected', async () => {
    const deps = fakeDeps({ attach: vi.fn(async () => { throw new MemberAttachError('service', 'the member set of WEB-1 is frozen: task t1 was already claimed'); }) });

    const unregistered = await call(deps, 'POST', '/api/issues/WEB-1/members', operator, { projects: ['nope'] });
    expect(unregistered.status).toBe(400);
    expect(unregistered.body.error).toContain('nope');
    expect((await call(deps, 'POST', '/api/issues/WEB-1/members', operator, { projects: ['../escape'] })).status).toBe(400);

    // A conversation bound to another project has no permission for the home.
    const denied = await call(deps, 'POST', '/api/issues/WEB-1/members', token('deploy-chat', 'conversation', 'conversation'), { projects: ['service'] });
    expect(denied).toEqual({ status: 403, body: { error: 'the caller has no permission for project web', key: 'web' } });
    // The Flywheel may attach only the keys its running book item lists.
    const flywheelDenied = await call(deps, 'POST', '/api/issues/WEB-1/members', token('flywheel', 'conversation', 'flywheel'), { projects: ['deploy'] });
    expect(flywheelDenied.status).toBe(403);
    expect(flywheelDenied.body.key).toBe('deploy');
    expect(deps.attach).not.toHaveBeenCalled();

    const conflict = await call(deps, 'POST', '/api/issues/WEB-1/members', operator, { projects: ['service'] });
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({ key: 'service' });
    expect(String(conflict.body.error)).toContain('frozen');
    // Only the 409 reached the door, whose own refusal runs before any worktree is added.
    expect(deps.attach).toHaveBeenCalledTimes(1);
  });

  it('maps a membership record conflict from the door to 409 and a bad body to 400', async () => {
    const deps = fakeDeps({ attach: vi.fn(async () => { throw new IncompleteMembershipError('WEB-1', 'member service is listed twice'); }) });
    expect((await call(deps, 'POST', '/api/issues/WEB-1/members', operator, { projects: ['service'] })).status).toBe(409);
    expect((await call(deps, 'POST', '/api/issues/WEB-1/members', operator, { projects: [] })).status).toBe(400);
    expect((await call(deps, 'POST', '/api/issues/WEB-1/members', operator, { projects: ['service'], intent: 'detach' })).status).toBe(400);
    expect((await call(deps, 'POST', '/api/issues/WEB-1/members', operator, { projects: ['service'], dryRun: 'yes' })).status).toBe(400);
    expect((await call(deps, 'POST', '/api/issues/not-an-issue/members', operator, { projects: ['service'] })).status).toBe(400);
  });

  it('lets the operator, the home conversation and the Flywheel for book members attach, revalidating in the door', async () => {
    const deps = fakeDeps();
    const byOperator = await call(deps, 'POST', '/api/issues/web-1/members', operator, { projects: ['service'], dryRun: true });
    expect(byOperator).toEqual({ status: 200, body: attachResult });
    const [issueId, keys, options] = deps.attach.mock.calls[0]! as [string, string[], { dryRun: boolean; authorize: (key: string) => boolean }];
    expect(issueId).toBe('WEB-1');
    expect(keys).toEqual(['service']);
    expect(options.dryRun).toBe(true);
    expect(options.authorize('deploy')).toBe(true);

    expect((await call(deps, 'POST', '/api/issues/WEB-1/members', token('web-chat', 'conversation', 'conversation'), { projects: ['service', 'deploy'] })).status).toBe(200);
    expect((await call(deps, 'POST', '/api/issues/WEB-1/members', token('flywheel', 'conversation', 'flywheel'), { projects: ['service'] })).status).toBe(200);
    const flywheelOptions = deps.attach.mock.calls[2]![2] as { authorize: (key: string) => boolean };
    expect(flywheelOptions.authorize('service')).toBe(true);
    expect(flywheelOptions.authorize('deploy')).toBe(false);
  });

  it('isolated agent token refused on POST and allowed to GET its own issue', async () => {
    const deps = fakeDeps();
    const post = await call(deps, 'POST', '/api/issues/WEB-1/members', workAgent, { projects: ['service'] });
    expect(post.status).toBe(403);
    // A token with no role counts as isolated too.
    expect((await call(deps, 'POST', '/api/issues/WEB-1/members', token('agent-web-1', 'agent'), { projects: ['service'] })).status).toBe(403);
    expect(deps.attach).not.toHaveBeenCalled();

    const own = await call(deps, 'GET', '/api/issues/WEB-1/members', workAgent);
    expect(own.status).toBe(200);
    expect(own.body.issueId).toBe('WEB-1');
    expect((await call(deps, 'GET', '/api/issues/WEB-2/members', workAgent)).status).toBe(403);
  });

  it('lets an isolated token through the fence only for its own issue members read', () => {
    const fenceDeps: IsolatedFenceDeps = {
      agent: (id) => (id === 'agent-web-1' ? { issueId: 'WEB-1', parentId: null } : null),
      conversation: (name) => (name === 'web-1-chat' ? { name, tmuxSession: `conv-${name}`, issueId: 'WEB-1', parentName: null } : null),
      isolationEnabled: () => true,
    };
    expect(isolatedAgentFence(workAgent, 'GET', '/api/issues/WEB-1/members', fenceDeps)).toBeNull();
    expect(isolatedAgentFence(workAgent, 'GET', '/api/issues/web-1/members', fenceDeps)).toBeNull();
    expect(isolatedAgentFence(workAgent, 'GET', '/api/issues/WEB-2/members', fenceDeps)).toBe(ISOLATED_FENCED);
    expect(isolatedAgentFence(token('web-1-chat', 'conversation'), 'GET', '/api/issues/WEB-1/members', fenceDeps)).toBeNull();
    expect(isolatedAgentFence(workAgent, 'POST', '/api/issues/WEB-1/members', fenceDeps)).toBe(ISOLATED_FENCED);
    expect(isolatedAgentFence(workAgent, 'GET', '/api/issues/WEB-1/workspace', fenceDeps)).toBe(ISOLATED_FENCED);
  });

  it('attaches for the operator with no host setting and GET returns no capability field', async () => {
    const deps = fakeDeps();
    const post = await call(deps, 'POST', '/api/issues/WEB-1/members', operator, { projects: ['service'] });
    expect(post.status).toBe(200);
    expect(deps.attach).toHaveBeenCalledTimes(1);

    const get = await call(deps, 'GET', '/api/issues/WEB-1/members', operator);
    expect(get.status).toBe(200);
    expect(get.body).not.toHaveProperty('capability');
    expect((get.body.members as unknown[]).length).toBe(2);
  });
});

describe('GET /api/issues/:id/members (PAN-6944)', () => {
  it('returns public member data with head, base and the merge-set PR URL', async () => {
    const get = await call(fakeDeps(), 'GET', '/api/issues/WEB-1/members', null);
    expect(get).toEqual({
      status: 200,
      body: {
        issueId: 'WEB-1',
        home: 'web',
        members: [
          { key: 'web', isHome: true, path: '/repos/web/workspaces/feature-web-1', branch: 'feature/web-1', defaultBranch: 'main', targetBranch: 'main', baseSha: 'base-web', head: 'head-web', state: 'ready', prUrl: 'https://github.com/acme/web/pull/7', adopted: false },
          { key: 'service', isHome: false, path: '/repos/web/workspaces/.members/service/feature-web-1', branch: 'feature/web-1', defaultBranch: 'main', targetBranch: 'main', baseSha: null, head: null, state: 'preparing', prUrl: null, adopted: false },
        ],
      },
    });
  });

  it('returns no members for an ordinary issue and 409 for a corrupt record', async () => {
    expect(await call(fakeDeps(), 'GET', '/api/issues/WEB-9/members', operator)).toEqual({
      status: 200,
      body: { issueId: 'WEB-9', home: 'web', members: [], trackerOwnsStatus: false },
    });
    const corrupt = fakeDeps({ resolveMembers: () => { throw new IncompleteMembershipError('WEB-1', 'member service is listed twice'); } });
    const get = await call(corrupt, 'GET', '/api/issues/WEB-1/members', operator);
    expect(get.status).toBe(409);
    expect(String(get.body.error)).toContain('listed twice');
  });

  it('needs read:state to read and operate to attach', () => {
    expect(requiredScopeFor('GET', '/api/issues/WEB-1/members')).toBe('read:state');
    expect(requiredScopeFor('POST', '/api/issues/WEB-1/members')).toBe('operate');
  });
});

describe('membersMutationCaller', () => {
  it('fails closed for credentials it does not name', () => {
    expect(membersMutationCaller(null).kind).toBe('refused');
    expect(membersMutationCaller({ kind: 'root-session' })).toEqual({ kind: 'operator' });
    expect(membersMutationCaller({ kind: 'token', tokenId: 'b', scopes: ['operate'], oauthClientId: 'bot' }).kind).toBe('refused');
    expect(membersMutationCaller({ kind: 'member', tokenId: 'm', userId: 'u', orgId: 'o', login: 'l', scopes: [] }).kind).toBe('refused');
  });
});
