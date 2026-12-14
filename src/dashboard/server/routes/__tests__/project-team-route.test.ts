/**
 * PAN-2608 D-10: the project Team routes. Auth guards, the channel marker, the project lookup and the service
 * are mocked so each check is observed on its own: a secure-channel request is refused, an unknown project is
 * 404, a mutation needs the mutation guard and a root session, and answers are no-store without the token.
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const TOKEN = `odd_${'a'.repeat(64)}`;

const mocks = vi.hoisted(() => ({
  channel: null as unknown,
  credentialKind: 'root-session' as string | null,
  projects: { overdeck: { name: 'Overdeck', path: '/p' } } as Record<string, { name: string; path: string }>,
  service: {
    view: vi.fn(),
    share: vi.fn(),
    join: vi.fn(),
    choices: vi.fn(),
    link: vi.fn(),
    unlink: vi.fn(),
    invite: vi.fn(),
    revokeInvitation: vi.fn(),
    updateMember: vi.fn(),
    removeMember: vi.fn(),
    history: vi.fn(),
  },
  readTeamAudit: vi.fn(),
}));

vi.mock('../../channel-peer.js', () => ({ channelOfRequest: () => mocks.channel }));
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  getProjectSync: (key: string) => mocks.projects[key] ?? null,
}));
vi.mock('../../services/project-team.js', () => ({ projectTeamService: () => mocks.service }));
vi.mock('../../../../lib/teams/team-audit.js', () => ({ readTeamAudit: mocks.readTeamAudit }));
vi.mock('../dashboard-auth.js', async () => {
  const { jsonResponse } = await import('../../http-helpers.js');
  return {
    rejectUnauthorizedDashboardRequest: (request: { headers: Record<string, string> }) =>
      request.headers['x-test-auth'] === 'yes' ? null : jsonResponse({ error: 'unauthorized' }, { status: 401 }),
    // Stands in for the real guard: a mutation without the CSRF header is refused.
    rejectUnsafeDashboardMutationRequest: (request: { headers: Record<string, string> }) =>
      request.headers['x-test-auth'] !== 'yes'
        ? jsonResponse({ error: 'unauthorized' }, { status: 401 })
        : request.headers['x-test-csrf'] === 'yes'
          ? null
          : jsonResponse({ error: 'Invalid CSRF token' }, { status: 403 }),
    resolveRequestCredential: () => (mocks.credentialKind === null ? null : { kind: mocks.credentialKind }),
  };
});

const { projectTeamRouteLayer } = await import('../project-team.js');
const { requiredScopeFor } = await import('../../route-scopes.js');

async function send(method: string, path: string, opts: { body?: unknown; csrf?: boolean; auth?: boolean } = {}) {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  if (opts.auth !== false) headers['x-test-auth'] = 'yes';
  if (opts.csrf !== false) headers['x-test-csrf'] = 'yes';
  const req = HttpServerRequest.fromWeb(
    new Request(`http://localhost${path}`, { method, headers, body: opts.body === undefined ? undefined : JSON.stringify(opts.body) }),
  );
  const response = await Effect.runPromise(
    Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(projectTeamRouteLayer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, req))),
  );
  const text = await HttpServerResponse.toWeb(response).text();
  return { status: response.status, headers: response.headers, text, json: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

const ALL_ROUTES: Array<[string, string, unknown?]> = [
  ['GET', '/api/projects/overdeck/team'],
  ['POST', '/api/projects/overdeck/team/share', { teamName: 'Platform' }],
  ['POST', '/api/projects/overdeck/team/join', { code: 'odi_x' }],
  ['GET', '/api/projects/overdeck/team/choices'],
  ['POST', '/api/projects/overdeck/team/link', { orgId: 'o1', projectId: 'p1' }],
  ['DELETE', '/api/projects/overdeck/team/link'],
  ['POST', '/api/projects/overdeck/team/invitations', { githubLogin: 'bob', orgRole: 'member', access: null }],
  ['DELETE', '/api/projects/overdeck/team/invitations/i1'],
  ['PATCH', '/api/projects/overdeck/team/members/u1', { orgRole: 'admin' }],
  ['DELETE', '/api/projects/overdeck/team/members/u1'],
  ['GET', '/api/projects/overdeck/team/history'],
  ['GET', '/api/projects/overdeck/team/audit'],
];

beforeEach(() => {
  mocks.channel = null;
  mocks.credentialKind = 'root-session';
  for (const fn of Object.values(mocks.service)) {
    fn.mockReset();
    fn.mockResolvedValue({ ok: true, value: { done: true } });
  }
  mocks.service.view.mockResolvedValue({ state: 'local', signedIn: true });
  mocks.readTeamAudit.mockReset();
  mocks.readTeamAudit.mockResolvedValue([]);
});

describe('project team routes (PAN-2608 D-10)', () => {
  it('every route refuses a secure-channel request with 403 before the service runs', async () => {
    mocks.channel = { environmentId: 'peer' };
    for (const [method, path, body] of ALL_ROUTES) {
      const res = await send(method, path, { body });
      expect(res.status, `${method} ${path}`).toBe(403);
    }
    for (const fn of Object.values(mocks.service)) expect(fn).not.toHaveBeenCalled();
    expect(mocks.readTeamAudit).not.toHaveBeenCalled();
  });

  it('an unknown project key answers 404 Project not found', async () => {
    const res = await send('GET', '/api/projects/nope/team');
    expect(res.status).toBe(404);
    expect(res.json).toEqual({ error: 'Project not found' });
    expect((await send('POST', '/api/projects/nope/team/join', { body: { code: 'odi_x' } })).status).toBe(404);
  });

  it('a mutation without the mutation guard, or with the internal token, is refused before the service runs', async () => {
    const noGuard = await send('POST', '/api/projects/overdeck/team/join', { body: { code: 'odi_x' }, csrf: false });
    expect(noGuard.status).toBe(403);
    expect(noGuard.json).toEqual({ error: 'Invalid CSRF token' });

    for (const kind of ['internal-token', 'token', 'device']) {
      mocks.credentialKind = kind;
      for (const [method, path, body] of ALL_ROUTES.filter(([m]) => m !== 'GET')) {
        const res = await send(method, path, { body });
        expect(res.status, `${kind} ${method} ${path}`).toBe(403);
        expect(res.json).toEqual({ error: 'operator-session-required' });
      }
    }
    for (const fn of Object.values(mocks.service)) expect(fn).not.toHaveBeenCalled();
  });

  it('reads need the dashboard credential but not a root session', async () => {
    expect((await send('GET', '/api/projects/overdeck/team', { auth: false })).status).toBe(401);
    mocks.credentialKind = 'internal-token';
    expect((await send('GET', '/api/projects/overdeck/team')).status).toBe(200);
  });

  it('a GET answers no-store and never carries the device token', async () => {
    mocks.service.view.mockResolvedValue({
      state: 'shared',
      org: { orgId: 'o1', name: 'Platform' },
      project: { projectId: 'p1', name: 'overdeck' },
      me: { userId: 'u1', orgRole: 'owner', access: 'owner' },
      members: [],
      invitations: [],
      canManage: true,
    });
    const res = await send('GET', '/api/projects/overdeck/team');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json).toMatchObject({ state: 'shared' });
    expect(res.text).not.toContain(TOKEN);
    expect(mocks.service.view).toHaveBeenCalledWith('overdeck');
  });

  it('passes a refusal through with its status, and validates bodies before calling the service', async () => {
    mocks.service.join.mockResolvedValue({ ok: false, status: 410, error: 'invitation_expired' });
    const refused = await send('POST', '/api/projects/overdeck/team/join', { body: { code: 'odi_x' } });
    expect(refused.status).toBe(410);
    expect(refused.json).toEqual({ error: 'invitation_expired' });
    mocks.service.view.mockRejectedValue(new Error('Cannot read /home/x/team-links.json: bad'));
    expect(await send('GET', '/api/projects/overdeck/team')).toMatchObject({ status: 500, json: { error: 'Cannot read /home/x/team-links.json: bad' } });

    mocks.service.join.mockClear();
    for (const [method, path, body, field] of [
      ['POST', '/api/projects/overdeck/team/share', { teamName: '' }, 'teamName'],
      ['POST', '/api/projects/overdeck/team/join', {}, 'code'],
      ['POST', '/api/projects/overdeck/team/link', { orgId: 'o1' }, 'projectId'],
      ['POST', '/api/projects/overdeck/team/invitations', { githubLogin: 'bob', orgRole: 'owner' }, 'orgRole'],
      ['PATCH', '/api/projects/overdeck/team/members/u1', {}, 'body'],
      ['PATCH', '/api/projects/overdeck/team/members/u1', { access: { scope: 'all', role: 'viewer' } }, 'access'],
      ['GET', '/api/projects/overdeck/team/history?limit=500', undefined, 'limit'],
    ] as const) {
      const res = await send(method, path, { body });
      expect(res.status, `${method} ${path}`).toBe(400);
      expect(res.json).toEqual({ error: 'invalid_request', field });
    }
    expect(mocks.service.join).not.toHaveBeenCalled();
  });

  it('hands each route its arguments', async () => {
    await send('POST', '/api/projects/overdeck/team/share', { body: { teamName: ' Platform ' } });
    expect(mocks.service.share).toHaveBeenCalledWith('overdeck', { teamName: 'Platform', projectName: 'Overdeck' });
    await send('POST', '/api/projects/overdeck/team/link', { body: { orgId: 'o1', newProjectName: 'overdeck' } });
    expect(mocks.service.link).toHaveBeenCalledWith('overdeck', { orgId: 'o1', newProjectName: 'overdeck' });
    await send('POST', '/api/projects/overdeck/team/invitations', { body: { githubLogin: 'bob', orgRole: 'member', access: { scope: 'project', role: 'editor' } } });
    expect(mocks.service.invite).toHaveBeenCalledWith('overdeck', { githubLogin: 'bob', orgRole: 'member', access: { scope: 'project', role: 'editor' } });
    await send('PATCH', '/api/projects/overdeck/team/members/u1', { body: { access: { scope: 'instance', role: null } } });
    expect(mocks.service.updateMember).toHaveBeenCalledWith('overdeck', 'u1', { access: { scope: 'instance', role: null } });
    await send('DELETE', '/api/projects/overdeck/team/invitations/i1');
    expect(mocks.service.revokeInvitation).toHaveBeenCalledWith('overdeck', 'i1');
    await send('GET', '/api/projects/overdeck/team/history?limit=20');
    expect(mocks.service.history).toHaveBeenCalledWith('overdeck', 20);
  });

  // AC team-audit.ac4
  it('the audit route answers the newest entries of the project, no-store, with limit 1..500 (PAN-630)', async () => {
    const entries = [
      { v: 1, seq: 7, at: '2026-12-14T00:00:07.000Z', actor: { kind: 'operator' }, action: 'access.revoked', projectKey: 'overdeck', outcome: 'allowed' },
      { v: 1, seq: 5, at: '2026-12-14T00:00:05.000Z', actor: { kind: 'system' }, action: 'access.changed', projectKey: 'overdeck', outcome: 'allowed' },
    ];
    mocks.readTeamAudit.mockResolvedValue(entries);
    const res = await send('GET', '/api/projects/overdeck/team/audit?limit=2');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json).toEqual({ entries });
    expect(mocks.readTeamAudit).toHaveBeenCalledWith({ projectKey: 'overdeck', limit: 2 });

    await send('GET', '/api/projects/overdeck/team/audit');
    expect(mocks.readTeamAudit).toHaveBeenLastCalledWith({ projectKey: 'overdeck', limit: 100 });

    mocks.readTeamAudit.mockClear();
    for (const limit of ['0', '501', 'abc', '-1']) {
      const invalid = await send('GET', `/api/projects/overdeck/team/audit?limit=${limit}`);
      expect(invalid.status, limit).toBe(400);
      expect(invalid.json).toEqual({ error: 'invalid_request', field: 'limit' });
    }
    expect(mocks.readTeamAudit).not.toHaveBeenCalled();
  });

  // AC team-audit.ac4
  it('the audit route needs admin, so a credential the dashboard guard refuses never reads the log (PAN-630)', async () => {
    expect(requiredScopeFor('GET', '/api/projects/overdeck/team/audit')).toBe('admin');
    const refused = await send('GET', '/api/projects/overdeck/team/audit', { auth: false });
    expect(refused.status).toBe(401);
    expect(mocks.readTeamAudit).not.toHaveBeenCalled();
  });
});
