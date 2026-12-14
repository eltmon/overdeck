/**
 * PAN-2608 D-10: the project Team routes. Auth guards, the channel marker, the project lookup and the service
 * are mocked so each check is observed on its own: a secure-channel request is refused, an unknown project is
 * 404, a mutation needs the mutation guard and a root session, and answers are no-store without the token.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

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
    linkedOrgId: vi.fn(),
    memberAccess: vi.fn(),
  },
  readTeamAudit: vi.fn(),
  appendTeamAudit: vi.fn(),
  membership: { invalidate: vi.fn(), refreshNow: vi.fn() },
}));

vi.mock('../../channel-peer.js', () => ({ channelOfRequest: () => mocks.channel }));
vi.mock('../../../../lib/projects.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../../../lib/projects.js')>()),
  getProjectSync: (key: string) => mocks.projects[key] ?? null,
}));
vi.mock('../../services/project-team.js', () => ({ projectTeamService: () => mocks.service }));
vi.mock('../../../../lib/teams/team-audit.js', () => ({ readTeamAudit: mocks.readTeamAudit, appendTeamAudit: mocks.appendTeamAudit }));
vi.mock('../../services/team-membership.js', () => ({ teamMembership: () => mocks.membership }));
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
const accessTokens = await import('../../../../lib/access-tokens.js');
const { registerDeviceConnection } = await import('../../device-connections.js');
const internalToken = await import('../../../../lib/internal-token.js');
const realAuth = await vi.importActual<typeof import('../dashboard-auth.js')>('../dashboard-auth.js');

const ORG_ID = '7c9e6679-7425-40de-944b-e07fc1f90ae7';
const MEMBER_USER = '0f8fad5b-d9cb-469f-a165-70867728950e';
const originalHome = process.env.OVERDECK_HOME;
let home: string;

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
  ['GET', '/api/projects/overdeck/team/dashboard-access'],
  ['POST', '/api/projects/overdeck/team/dashboard-access', { userId: 'u1' }],
  ['DELETE', '/api/projects/overdeck/team/dashboard-access/t1'],
];

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-630-team-route-'));
  process.env.OVERDECK_HOME = home;
  accessTokens._resetAccessTokensForTests();
  mocks.channel = null;
  mocks.credentialKind = 'root-session';
  for (const fn of Object.values(mocks.service)) {
    fn.mockReset();
    fn.mockResolvedValue({ ok: true, value: { done: true } });
  }
  mocks.service.view.mockResolvedValue({ state: 'local', signedIn: true });
  mocks.readTeamAudit.mockReset();
  mocks.readTeamAudit.mockResolvedValue([]);
  mocks.appendTeamAudit.mockReset();
  mocks.appendTeamAudit.mockResolvedValue(undefined);
  mocks.service.linkedOrgId.mockResolvedValue(ORG_ID);
  mocks.membership.invalidate.mockReset();
  mocks.membership.refreshNow.mockReset();
  mocks.membership.refreshNow.mockResolvedValue(undefined);
});

afterEach(async () => {
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  internalToken._resetInternalTokenCacheForTests();
  await accessTokens._settleAccessTokenWritesForTests();
  accessTokens._resetAccessTokensForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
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

  // AC member-pairing.ac3
  it('refuses dashboard-access grants from the internal token before reading A3', async () => {
    mocks.credentialKind = 'internal-token';
    const res = await send('POST', '/api/projects/overdeck/team/dashboard-access', { body: { userId: MEMBER_USER } });
    expect(res.status).toBe(403);
    expect(res.json).toEqual({ error: 'operator-session-required' });
    expect(mocks.service.memberAccess).not.toHaveBeenCalled();
  });

  // AC member-pairing.ac3
  it('answers 404 member_not_found, 409 no-access, and on success exactly { code, expiresAt } after an awaited audit line', async () => {
    mocks.service.memberAccess.mockResolvedValue({ ok: false, status: 404, error: 'member_not_found' });
    const missing = await send('POST', '/api/projects/overdeck/team/dashboard-access', { body: { userId: MEMBER_USER } });
    expect(missing.status).toBe(404);
    expect(missing.json).toEqual({ error: 'member_not_found' });

    mocks.service.memberAccess.mockResolvedValue({ ok: true, value: { orgId: ORG_ID, userId: MEMBER_USER, login: 'octo', role: null } });
    const noAccess = await send('POST', '/api/projects/overdeck/team/dashboard-access', { body: { userId: MEMBER_USER } });
    expect(noAccess.status).toBe(409);
    expect(noAccess.json).toEqual({ error: 'no-access' });
    expect(mocks.appendTeamAudit).not.toHaveBeenCalled();

    mocks.service.memberAccess.mockResolvedValue({ ok: true, value: { orgId: ORG_ID, userId: MEMBER_USER, login: 'octo', role: 'editor' } });
    const granted = await send('POST', '/api/projects/overdeck/team/dashboard-access', { body: { userId: MEMBER_USER } });
    expect(granted.status).toBe(200);
    expect(granted.headers['cache-control']).toBe('no-store');
    expect(Object.keys(granted.json ?? {}).sort()).toEqual(['code', 'expiresAt']);
    expect(granted.json?.code).toMatch(/^odp_[0-9a-f]{64}$/);
    expect(mocks.service.memberAccess).toHaveBeenLastCalledWith('overdeck', MEMBER_USER);
    expect(mocks.appendTeamAudit).toHaveBeenCalledWith(expect.objectContaining({ action: 'access.granted', actor: { kind: 'operator' }, projectKey: 'overdeck' }));

    mocks.appendTeamAudit.mockRejectedValue(new Error('EIO'));
    const unaudited = await send('POST', '/api/projects/overdeck/team/dashboard-access', { body: { userId: MEMBER_USER } });
    expect(unaudited.status).toBe(503);
    expect(unaudited.json).toEqual({ error: 'audit-unavailable' });
  });

  // AC member-pairing.ac4
  it('revokes a member credential of the org: its next request is 401, its connections close, one operator access.revoked line', async () => {
    const { token, record } = await accessTokens.createAccessToken({ name: 'Teammate octo', kind: 'member', scopes: [], memberUserId: MEMBER_USER, memberLogin: 'octo', orgId: ORG_ID });
    const closed = vi.fn();
    registerDeviceConnection(record.id, closed);
    const bearer = { authorization: `Bearer ${token}` };
    expect(realAuth.resolveDashboardCredential(bearer)).toMatchObject({ kind: 'member', tokenId: record.id });

    const listed = await send('GET', '/api/projects/overdeck/team/dashboard-access');
    expect(listed.json).toEqual({ credentials: [{ tokenId: record.id, userId: MEMBER_USER, login: 'octo', createdAt: record.createdAt, lastUsedAt: null, activeWork: [] }] });

    const res = await send('DELETE', `/api/projects/overdeck/team/dashboard-access/${record.id}`);
    expect(res.status).toBe(200);
    // The real auth gate answers 503 until an internal token is configured; with one, a revoked bearer is 401.
    process.env.OVERDECK_INTERNAL_TOKEN = 'team-route-internal-token';
    internalToken._resetInternalTokenCacheForTests();
    expect(closed).toHaveBeenCalledTimes(1);
    const next = realAuth.rejectUnauthorizedDashboardRequest({ method: 'GET', url: '/api/team/me', headers: bearer } as unknown as Parameters<typeof realAuth.rejectUnauthorizedDashboardRequest>[0]);
    expect(next?.status).toBe(401);
    expect(mocks.appendTeamAudit.mock.calls.filter(([entry]) => (entry as { action: string }).action === 'access.revoked')).toEqual([
      [expect.objectContaining({ actor: { kind: 'operator' }, tokenId: record.id, projectKey: 'overdeck' })],
    ]);

    expect((await send('DELETE', `/api/projects/overdeck/team/dashboard-access/${record.id}`)).status).toBe(404);
    const device = await accessTokens.createAccessToken({ name: 'tablet', kind: 'device', scopes: ['admin'] });
    expect((await send('DELETE', `/api/projects/overdeck/team/dashboard-access/${device.record.id}`)).status).toBe(404);
  });

  it('invalidates the org snapshot after a successful member change, member removal or unlink, and not after a failure', async () => {
    await send('PATCH', '/api/projects/overdeck/team/members/u1', { body: { orgRole: 'admin' } });
    await send('DELETE', '/api/projects/overdeck/team/members/u1');
    await send('DELETE', '/api/projects/overdeck/team/link');
    expect(mocks.membership.invalidate.mock.calls).toEqual([[ORG_ID], [ORG_ID], [ORG_ID]]);
    expect(mocks.membership.refreshNow).toHaveBeenCalledTimes(3);

    mocks.membership.invalidate.mockClear();
    mocks.service.removeMember.mockResolvedValue({ ok: false, status: 502, error: 'unreachable' });
    expect((await send('DELETE', '/api/projects/overdeck/team/members/u1')).status).toBe(502);
    expect(mocks.membership.invalidate).not.toHaveBeenCalled();
  });
});
