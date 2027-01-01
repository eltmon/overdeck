/**
 * PAN-630 member-fence: the pure member-route predicate, and the member branch of
 * rejectUnauthorizedDashboardRequest and rejectUnsafeDashboardMutationRequest (D-22).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Option } from 'effect';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../lib/access-tokens.js';
import { _resetInternalTokenCacheForTests } from '../../../lib/internal-token.js';
import { _resetTeamAuditForTests, readTeamAudit } from '../../../lib/teams/team-audit.js';
import {
  _resetDashboardSessionTokenForTests,
  dashboardCsrfToken,
  rejectUnauthorizedDashboardRequest,
  rejectUnsafeDashboardMutationRequest,
} from '../routes/dashboard-auth.js';
import { MEMBER_ROUTES, matchMemberRoute, teamMemberFence } from '../team-member-fence.js';
import { authorizeBrowserViewerUpgrade, authorizeDashboardUpgrade } from '../ws-auth.js';

const MEMBER = { kind: 'member' } as const;
const originalHome = process.env.OVERDECK_HOME;
let home: string;

function fakeRequest(method: string, url: string, headers: Record<string, string>) {
  return { method, url, headers, remoteAddress: Option.none() } as unknown as Parameters<typeof rejectUnauthorizedDashboardRequest>[0];
}

async function bodyOf(response: ReturnType<typeof rejectUnauthorizedDashboardRequest>) {
  const raw = response as unknown as { body: { body?: Uint8Array } };
  return JSON.parse(new TextDecoder().decode(raw.body.body));
}

describe('teamMemberFence (PAN-630)', () => {
  it('lists exactly the member routes', () => {
    expect(MEMBER_ROUTES.map((route) => `${route.method} ${route.pattern} ${route.action}`)).toEqual([
      'GET /api/team/me principal',
      'GET /api/team/projects/:projectKey/work read',
      'GET /api/team/projects/:projectKey/events read',
      'POST /api/team/projects/:projectKey/issues/:issueId/start act',
      'POST /api/team/projects/:projectKey/agents/:agentId/message act',
      'POST /api/team/projects/:projectKey/agents/:agentId/stop own',
      'GET /api/team/projects/:projectKey/queue read',
      'POST /api/team/projects/:projectKey/issues/:issueId/answer act',
      'POST /api/team/projects/:projectKey/issues/:issueId/owner act',
      'GET /api/team/inbox principal',
      'POST /api/team/inbox/read principal',
      'POST /api/team/preferences principal',
      'GET /api/team/projects/:projectKey/issues/:issueId/notes read',
      'POST /api/team/projects/:projectKey/issues/:issueId/notes act',
      'POST /api/team/projects/:projectKey/issues/:issueId/subscription read',
      'POST /api/team/projects/:projectKey/presence read',
      'GET /api/agent-directory/targets principal',
      'POST /api/managed-bots/:id/requests principal',
      'GET /api/managed-bots/jobs/:id principal',
      'POST /api/managed-bots/jobs/:id/stop principal',
      'GET /api/managed-bots/chats principal',
      'POST /api/managed-bots/:id/chats principal',
      'GET /api/managed-bots/chats/:id principal',
      'POST /api/managed-bots/chats/:id/messages principal',
      'POST /api/managed-bots/chats/:id/files principal',
      'GET /api/managed-bots/files/:id principal',
      'POST /api/managed-bots/chats/:id/invite principal',
      'POST /api/managed-bots/chats/:id/remove principal',
      'POST /api/managed-bots/chats/:id/state principal',
      'GET /api/managed-bots/shared principal',
      'GET /api/managed-bots/shared/:id principal',
      'POST /api/managed-bots/invites/accept principal',
      'GET /api/managed-bots/:id/members principal',
      'POST /api/managed-bots/:id/shared principal',
      'GET /api/managed-bots/:id/shared principal',
      'GET /api/managed-bots/:id/shared/events principal',
      'POST /api/managed-bots/handoffs principal',
      'GET /api/managed-bots/handoffs principal',
      'GET /api/managed-bots/handoffs/:id principal',
      'POST /api/managed-bots/handoffs/:id/cancel principal',
      'GET /api/managed-bots/rooms principal',
      'GET /api/managed-bots/rooms/:id principal',
      'POST /api/managed-bots/rooms/:id/posts principal',
      'POST /api/managed-bots/rooms/:id/files principal',
      'GET /api/managed-bots/rooms/files/:id principal',
      'POST /api/managed-bots/rooms/:id/stop principal',
      'POST /api/managed-bots/rooms/:id/delete principal',
      'GET /api/managed-bots/:id/memory principal',
      'POST /api/managed-bots/:id/memory principal',
      'GET /api/managed-bots/memory/:id principal',
      'POST /api/managed-bots/memory/:id/change principal',
      'GET /api/managed-bots/:id/context principal',
      'GET /api/managed-bots/:id/abilities principal',
      'POST /api/managed-bots/suggestions/:id/decide principal',
      'GET /api/managed-bots/items principal',
      'GET /api/managed-bots/items/:id principal',
      'POST /api/managed-bots/:id/items principal',
      'POST /api/managed-bots/items/:id/change principal',
      'POST /api/managed-bots/items/:id/state principal',
      'POST /api/managed-bots/:id/work principal',
      'GET /api/managed-bots/work/targets principal',
      'GET /api/managed-bots/work principal',
      'GET /api/managed-bots/work/:id principal',
      'POST /api/managed-bots/work/:id/stop principal',
      'GET /api/managed-bots/:id/specialist principal',
      'POST /api/managed-bots/:id/specialist principal',
      'GET /api/managed-bots/rules principal',
      'GET /api/managed-bots/rules/rooms principal',
      'GET /api/managed-bots/rules/:id principal',
      'POST /api/managed-bots/:id/rules/preview principal',
      'POST /api/managed-bots/:id/rules principal',
      'POST /api/managed-bots/rules/:id/change principal',
    ]);
  });

  // AC member-routes.ac1
  it('passes a member on the three shared-queue routes (PAN-6520) and still refuses the operator answer routes', () => {
    expect(teamMemberFence(MEMBER, 'GET', '/api/team/projects/alpha/queue')).toBe(false);
    expect(teamMemberFence(MEMBER, 'POST', '/api/team/projects/alpha/issues/PAN-1/answer')).toBe(false);
    expect(teamMemberFence(MEMBER, 'POST', '/api/team/projects/alpha/issues/PAN-1/owner')).toBe(false);
    expect(teamMemberFence(MEMBER, 'GET', '/api/agents/x/pending-questions')).toBe(true);
    expect(teamMemberFence(MEMBER, 'POST', '/api/agents/x/answer-question')).toBe(true);
  });

  // AC social-routes.ac1
  it('passes a member on the seven team-social routes (PAN-6521) and still refuses agent routes', () => {
    expect(teamMemberFence(MEMBER, 'GET', '/api/team/inbox')).toBe(false);
    expect(teamMemberFence(MEMBER, 'POST', '/api/team/inbox/read')).toBe(false);
    expect(teamMemberFence(MEMBER, 'POST', '/api/team/preferences')).toBe(false);
    expect(teamMemberFence(MEMBER, 'GET', '/api/team/projects/alpha/issues/PAN-1/notes')).toBe(false);
    expect(teamMemberFence(MEMBER, 'POST', '/api/team/projects/alpha/issues/PAN-1/notes')).toBe(false);
    expect(teamMemberFence(MEMBER, 'POST', '/api/team/projects/alpha/issues/PAN-1/subscription')).toBe(false);
    expect(teamMemberFence(MEMBER, 'POST', '/api/team/projects/alpha/presence')).toBe(false);
    expect(teamMemberFence(MEMBER, 'GET', '/api/agents/x/pending-questions')).toBe(true);
  });

  // AC admission.ac1
  it('lets a member ask a managed bot (PAN-8187) and refuses grants, decisions and the private view', () => {
    expect(teamMemberFence(MEMBER, 'POST', '/api/managed-bots/mb_1/requests')).toBe(false);
    expect(teamMemberFence(MEMBER, 'GET', '/api/managed-bots/jobs/mbj_1')).toBe(false);
    for (const [method, path] of [['GET', '/api/managed-bots'], ['GET', '/api/managed-bots/authority'], ['POST', '/api/managed-bots/mb_1/grants'], ['POST', '/api/managed-bots/grants/mbg_1/revoke'], ['POST', '/api/managed-bots/effects/mbe_1/decide'], ['POST', '/api/managed-bots/mb_1/chats/adopt'], ['GET', '/api/conversations/mbot-1/messages'], ['GET', '/api/conversations/mbot-1/attachments/plan.pdf']] as const) {
      expect(teamMemberFence(MEMBER, method, path), path).toBe(true);
    }
  });

  it('passes a member on a member route and refuses it on any other method, path, case or extra segment', () => {
    expect(teamMemberFence(MEMBER, 'GET', '/api/team/projects/alpha/work')).toBe(false);
    expect(teamMemberFence(MEMBER, 'POST', '/api/team/projects/alpha/agents/agent-x/stop')).toBe(false);
    expect(teamMemberFence(MEMBER, 'POST', '/api/team/projects/alpha/work')).toBe(true);
    expect(teamMemberFence(MEMBER, 'GET', '/api/Team/me')).toBe(true);
    expect(teamMemberFence(MEMBER, 'GET', '/api/team/projects/alpha/work/extra')).toBe(true);
    expect(teamMemberFence(MEMBER, 'GET', '/api/team/projects//work')).toBe(true);
    expect(teamMemberFence(MEMBER, 'GET', '/api/issues')).toBe(true);
    expect(matchMemberRoute('GET', '/api/team/me')?.action).toBe('principal');
  });

  it('never refuses a credential that is not a member', () => {
    for (const kind of ['internal-token', 'root-session', 'device', 'token', 'machine', 'phone', 'connector']) {
      expect(teamMemberFence({ kind }, 'POST', '/api/issues/PAN-1/deep-wipe')).toBe(false);
    }
  });
});

describe('member requests in the dashboard auth helpers (PAN-630 D-22)', () => {
  let token: string;

  beforeEach(async () => {
    home = await mkdtemp(join(tmpdir(), 'pan-630-member-fence-'));
    process.env.OVERDECK_HOME = home;
    process.env.OVERDECK_INTERNAL_TOKEN = 'member-fence-internal-token';
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    _resetAccessTokensForTests();
    _resetTeamAuditForTests();
    ({ token } = await createAccessToken({
      name: 'Teammate octo', kind: 'member', scopes: [],
      memberUserId: '0f8fad5b-d9cb-469f-a165-70867728950e', memberLogin: 'octo', orgId: '7c9e6679-7425-40de-944b-e07fc1f90ae7',
    }));
  });

  afterEach(async () => {
    await _settleAccessTokenWritesForTests();
    _resetAccessTokensForTests();
    delete process.env.OVERDECK_INTERNAL_TOKEN;
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    await rm(home, { recursive: true, force: true });
  });

  // AC member-fence.ac5
  it('lets a member through rejectUnauthorizedDashboardRequest on a member route, and refuses it elsewhere with one audit line', async () => {
    const bearer = { authorization: `Bearer ${token}` };
    expect(rejectUnauthorizedDashboardRequest(fakeRequest('GET', '/api/team/me', bearer))).toBeNull();
    expect(rejectUnauthorizedDashboardRequest(fakeRequest('GET', '/api/team/projects/alpha/work?x=1', bearer))).toBeNull();

    const refused = rejectUnauthorizedDashboardRequest(fakeRequest('POST', '/api/dashboard/session', bearer));
    expect(refused?.status).toBe(403);
    expect(await bodyOf(refused)).toEqual({ error: "A teammate's access reaches only the shared-project routes", code: 'team-route-not-shared' });
    const lines = await readTeamAudit({ limit: 10 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ method: 'POST', path: '/api/dashboard/session', outcome: 'denied', actor: { kind: 'member', login: 'octo' } });
  });

  // AC member-routes.ac1
  it('lets a member through on the shared-queue routes and refuses it on the operator pending-questions route (PAN-6520)', async () => {
    const bearer = { authorization: `Bearer ${token}` };
    expect(rejectUnauthorizedDashboardRequest(fakeRequest('GET', '/api/team/projects/alpha/queue', bearer))).toBeNull();
    expect(rejectUnauthorizedDashboardRequest(fakeRequest('POST', '/api/team/projects/alpha/issues/ALP-1/answer', bearer))).toBeNull();
    expect(rejectUnauthorizedDashboardRequest(fakeRequest('POST', '/api/team/projects/alpha/issues/ALP-1/owner', bearer))).toBeNull();
    const refused = rejectUnauthorizedDashboardRequest(fakeRequest('GET', '/api/agents/x/pending-questions', bearer));
    expect(refused?.status).toBe(403);
    expect(await bodyOf(refused)).toMatchObject({ code: 'team-route-not-shared' });
  });

  // AC member-fence.ac5
  it('makes a cookie-borne member mutation pass CSRF, and lets a Bearer member mutation skip it', () => {
    const start = '/api/team/projects/alpha/issues/ALP-1/start';
    const json = { 'content-type': 'application/json' };
    const cookie = rejectUnsafeDashboardMutationRequest(fakeRequest('POST', start, { ...json, cookie: `overdeck_device=${token}` }));
    expect(cookie?.status).toBe(403);
    expect(JSON.parse(new TextDecoder().decode((cookie as unknown as { body: { body: Uint8Array } }).body.body))).toEqual({ error: 'Invalid CSRF token' });
    expect(rejectUnsafeDashboardMutationRequest(fakeRequest('POST', start, { ...json, cookie: `overdeck_device=${token}`, 'x-overdeck-csrf-token': dashboardCsrfToken() }))).toBeNull();
    expect(rejectUnsafeDashboardMutationRequest(fakeRequest('POST', start, { ...json, authorization: `Bearer ${token}` }))).toBeNull();
  });

  // Every /ws/* upgrade other than /ws/terminal is scope-checked, so a scope-less member never opens one.
  it('refuses a member credential on every scope-checked socket upgrade', () => {
    const bearer = { authorization: `Bearer ${token}` };
    for (const scope of ['admin', 'operate', 'forward', 'read:events', 'tell'] as const) {
      expect(authorizeDashboardUpgrade(bearer, 'GET', scope), scope).toMatchObject({ ok: false, status: 403 });
    }
    expect(authorizeBrowserViewerUpgrade(bearer, 'GET')).toMatchObject({ ok: false, status: 403 });
  });
});
