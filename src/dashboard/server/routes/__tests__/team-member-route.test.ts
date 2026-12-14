/**
 * PAN-630 member-read-routes: GET /api/team/me and GET /api/team/projects/:projectKey/work, with the real
 * access-token registry and auth helpers, the real membership snapshot (A3 stubbed) and stubbed project,
 * issue and agent doors. Org A links `alpha` and `apex`; org B links `beta`.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../../lib/access-tokens.js';
import type { AgentState } from '../../../../lib/agents/agent-state-read.js';
import { memberStartedBy } from '../../../../lib/agents/provenance.js';
import { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } from '../../../../lib/internal-token.js';
import { _resetTeamAuditForTests, readTeamAudit } from '../../../../lib/teams/team-audit.js';
import type { TeamLink } from '../../../../lib/teams/team-links.js';
import { createTeamMembership, TEAM_MEMBERSHIP_MAX_AGE_MS, type TeamMembership } from '../../services/team-membership.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _setTeamMemberRouteDepsForTests, teamMemberRouteLayer } from '../team-member.js';

const INTERNAL_TOKEN = 'team-member-route-internal-token';
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const VIEWER = '11111111-1111-4111-8111-111111111111';
const TEAMMATE = '22222222-2222-4222-8222-222222222222';
const LINKS: Record<string, TeamLink> = {
  alpha: { orgId: ORG_A, projectId: 'p-alpha', linkedAt: '2026-12-01T00:00:00Z' },
  apex: { orgId: ORG_A, projectId: 'p-apex', linkedAt: '2026-12-01T00:00:00Z' },
  beta: { orgId: ORG_B, projectId: 'p-beta', linkedAt: '2026-12-01T00:00:00Z' },
};
const NAMES: Record<string, string> = { alpha: 'Alpha', apex: 'Apex', beta: 'Beta' };
const ISSUES = [
  { identifier: 'ALP-1', title: 'Alpha one', status: 'In Progress' },
  { identifier: 'ALP-2', title: 'Alpha two', status: 'Todo' },
  { identifier: 'BET-1', title: 'Beta one', status: 'Todo' },
];
const ISSUE_PROJECT: Record<string, string> = { 'ALP-1': 'alpha', 'ALP-2': 'alpha', 'BET-1': 'beta' };

function agent(id: string, issueId: string, role: AgentState['role'], startedBy: string): AgentState {
  return { id, issueId, role, status: 'running', startedBy } as AgentState;
}

const AGENTS = [
  agent('agent-alp-1', 'ALP-1', 'work', memberStartedBy(TEAMMATE)),
  agent('review-alp-1', 'ALP-1', 'review', 'operator:dashboard'),
  agent('agent-alp-2', 'ALP-2', 'work', 'operator:dashboard'),
  agent('agent-bet-1', 'BET-1', 'work', 'operator:dashboard'),
];

const originalHome = process.env.OVERDECK_HOME;
let home: string;
let membership: TeamMembership;
let getOrg: ReturnType<typeof vi.fn>;
let memberRecords: Array<{ id: string; memberUserId: string; memberLogin: string; orgId: string }>;

async function send(path: string, headers: Record<string, string>) {
  const req = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, { method: 'GET', headers }));
  const response = await Effect.runPromise(
    Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(teamMemberRouteLayer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, req))),
  );
  const text = await HttpServerResponse.toWeb(response).text();
  return { status: response.status, headers: response.headers, json: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

async function memberBearer(userId: string, orgId: string, login: string): Promise<Record<string, string>> {
  const { token, record } = await createAccessToken({ name: `Teammate ${login}`, kind: 'member', scopes: [], memberUserId: userId, memberLogin: login, orgId });
  memberRecords.push({ id: record.id, memberUserId: userId, memberLogin: login, orgId });
  return { authorization: `Bearer ${token}` };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date('2026-12-14T00:00:00Z'));
  home = await mkdtemp(join(tmpdir(), 'pan-630-team-member-route-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
  _resetTeamAuditForTests();
  memberRecords = [];
  getOrg = vi.fn(async (_base: string, _token: string, orgId: string) => ({
    ok: true as const,
    value: {
      org: { orgId, name: 'Team', createdBy: VIEWER, createdAt: 0 },
      projects: [],
      members: [
        { userId: VIEWER, githubLogin: 'vee', orgRole: 'member' as const, joinedAt: 0, access: [{ scope: 'project' as const, projectId: 'p-alpha', role: 'viewer' as const }] },
        { userId: TEAMMATE, githubLogin: 'mate', orgRole: 'member' as const, joinedAt: 0, access: [{ scope: 'instance' as const, projectId: null, role: 'editor' as const }] },
      ],
    },
  }));
  membership = createTeamMembership({
    listMemberRecords: () => memberRecords,
    readTeamLinks: async () => LINKS,
    readAccount: async () => ({ baseUrl: 'https://overdeck.example', accessToken: `odd_${'a'.repeat(64)}` }),
    getOrg: getOrg as never,
    revokeAccessToken: async () => null,
    closeDeviceConnections: () => 0,
    appendTeamAudit: async () => undefined,
    now: () => Date.now(),
  });
  _setTeamMemberRouteDepsForTests({
    accessDeps: () => ({
      effectiveRole: (orgId, userId, projectKey) => membership.effectiveRole(orgId, userId, projectKey),
      projectExists: (projectKey) => projectKey in NAMES,
      issueProject: (issueId) => ISSUE_PROJECT[issueId] ?? null,
      agentIssue: (agentId) => AGENTS.find((a) => a.id === agentId)?.issueId ?? null,
    }),
    membership: () => membership,
    readTeamLinks: async () => LINKS,
    hostLogin: async () => 'octo-host',
    projectName: (projectKey) => NAMES[projectKey] ?? null,
    openIssues: () => ISSUES,
    issueProject: (issueId) => ISSUE_PROJECT[issueId] ?? null,
    listAgents: () => AGENTS,
  });
});

afterEach(async () => {
  _setTeamMemberRouteDepsForTests();
  vi.useRealTimers();
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('teammate read routes (PAN-630)', () => {
  // AC member-read-routes.ac1
  it('gives a viewer of alpha only alpha issues, each agent owned by its starter', async () => {
    const viewer = await memberBearer(VIEWER, ORG_A, 'vee');
    await memberBearer(TEAMMATE, ORG_A, 'mate');
    await membership.refreshNow();
    const res = await send('/api/team/projects/alpha/work', viewer);
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store');
    expect(res.json).toEqual({
      issues: [
        {
          issueId: 'ALP-1', title: 'Alpha one', state: 'In Progress', owner: { kind: 'member', login: 'mate' },
          agents: [
            { agentId: 'agent-alp-1', role: 'work', status: 'running', owner: { kind: 'member', login: 'mate' } },
            { agentId: 'review-alp-1', role: 'review', status: 'running', owner: { kind: 'operator', login: 'octo-host' } },
          ],
        },
        {
          issueId: 'ALP-2', title: 'Alpha two', state: 'Todo', owner: { kind: 'operator', login: 'octo-host' },
          agents: [{ agentId: 'agent-alp-2', role: 'work', status: 'running', owner: { kind: 'operator', login: 'octo-host' } }],
        },
      ],
    });
  });

  // AC member-read-routes.ac2
  it('refuses the same viewer on beta with 403 not-shared and one denied audit line', async () => {
    const viewer = await memberBearer(VIEWER, ORG_A, 'vee');
    await membership.refreshNow();
    const res = await send('/api/team/projects/beta/work', viewer);
    expect(res.status).toBe(403);
    expect(res.json).toEqual({ error: 'team-forbidden', reason: 'not-shared' });
    const lines = await readTeamAudit({ limit: 10 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ outcome: 'denied', status: 403, reason: 'not-shared', projectKey: 'beta', method: 'GET', path: '/api/team/projects/beta/work' });
  });

  // AC member-read-routes.ac3
  it('answers the internal token as the operator with every linked project, and a member with its own projects and roles', async () => {
    const operator = await send('/api/team/me', { [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN });
    expect(operator.status).toBe(200);
    expect(operator.json).toEqual({
      principal: { kind: 'operator', login: 'octo-host' },
      projects: [
        { projectKey: 'alpha', name: 'Alpha', role: 'operator' },
        { projectKey: 'apex', name: 'Apex', role: 'operator' },
        { projectKey: 'beta', name: 'Beta', role: 'operator' },
      ],
    });

    const viewer = await memberBearer(VIEWER, ORG_A, 'vee');
    const mate = await memberBearer(TEAMMATE, ORG_A, 'mate');
    await membership.refreshNow();
    expect((await send('/api/team/me', viewer)).json).toEqual({
      principal: { kind: 'member', login: 'vee', orgId: ORG_A },
      projects: [{ projectKey: 'alpha', name: 'Alpha', role: 'viewer' }],
    });
    expect((await send('/api/team/me', mate)).json).toEqual({
      principal: { kind: 'member', login: 'mate', orgId: ORG_A },
      projects: [
        { projectKey: 'alpha', name: 'Alpha', role: 'editor' },
        { projectKey: 'apex', name: 'Apex', role: 'editor' },
      ],
    });
  });

  // AC member-read-routes.ac5
  it('answers a member 503 team-unavailable before the first refresh and 90 s after the last successful one', async () => {
    const viewer = await memberBearer(VIEWER, ORG_A, 'vee');
    const before = await send('/api/team/me', viewer);
    expect(before.status).toBe(503);
    expect(before.json).toEqual({ error: 'team-unavailable' });

    await membership.refreshNow();
    expect((await send('/api/team/me', viewer)).status).toBe(200);

    vi.setSystemTime(Date.now() + TEAM_MEMBERSHIP_MAX_AGE_MS + 1);
    const stale = await send('/api/team/me', viewer);
    expect(stale.status).toBe(503);
    expect(stale.json).toEqual({ error: 'team-unavailable' });
    expect((await send('/api/team/projects/alpha/work', viewer)).status).toBe(503);
  });

  // AC member-events.ac3
  it('refuses a viewer of beta on alpha\'s event stream with 403 before any frame', async () => {
    const betaViewer = await memberBearer(VIEWER, ORG_B, 'vee');
    await membership.refreshNow();
    const res = await send('/api/team/projects/alpha/events', betaViewer);
    expect(res.status).toBe(403);
    expect(res.headers['content-type']).toContain('application/json');
    expect(res.json).toEqual({ error: 'team-forbidden', reason: 'not-shared' });
  });

  it('answers 401 without a credential', async () => {
    expect((await send('/api/team/me', {})).status).toBe(401);
  });
});
