/**
 * PAN-630 member-read-routes: GET /api/team/me and GET /api/team/projects/:projectKey/work, with the real
 * access-token registry and auth helpers, the real membership snapshot (A3 stubbed) and stubbed project,
 * issue and agent doors. Org A links `alpha` and `apex`; org B links `beta`.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../../lib/access-tokens.js';
import type { AgentState } from '../../../../lib/agents/agent-state-read.js';
import { memberStartedBy } from '../../../../lib/agents/provenance.js';
import { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } from '../../../../lib/internal-token.js';
import { listLiveForeignMessages } from '../../../../lib/overdeck/foreign-message-records.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { _resetTeamAuditForTests, appendTeamAudit, readTeamAudit } from '../../../../lib/teams/team-audit.js';
import { jsonResponse } from '../../http-helpers.js';
import type { TeamLink } from '../../../../lib/teams/team-links.js';
import { approvalGate } from '../../services/approval-gate.js';
import { TEAM_PRIMARY_ONLY_BODY } from '../../services/factory-queue.js';
import { teamDoor } from '../../services/team-door.js';
import { createTeamMembership, TEAM_MEMBERSHIP_MAX_AGE_MS, type TeamMembership } from '../../services/team-membership.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _setTeamMemberRouteDepsForTests, teamMemberRouteDeps, teamMemberRouteLayer } from '../team-member.js';

const INTERNAL_TOKEN = 'team-member-route-internal-token';
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const VIEWER = '11111111-1111-4111-8111-111111111111';
const TEAMMATE = '22222222-2222-4222-8222-222222222222';
const OWNER = '33333333-3333-4333-8333-333333333333';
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
let unregister: () => void;
let getOrg: ReturnType<typeof vi.fn>;
let memberRecords: Array<{ id: string; memberUserId: string; memberLogin: string; orgId: string }>;
let doors: { spawn: ReturnType<typeof vi.fn>; message: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn>; audit: ReturnType<typeof vi.fn> };

async function sendPost(path: string, headers: Record<string, string>, body: unknown = {}) {
  const req = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, {
    method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body),
  }));
  const response = await Effect.runPromise(
    Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(teamMemberRouteLayer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, req))) as Effect.Effect<HttpServerResponse.HttpServerResponse>,
  );
  const text = await HttpServerResponse.toWeb(response).text();
  return { status: response.status, json: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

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
  closeOverdeckDatabase();
  // The gate keeps the requests; what its door does after a yes is in team-door.test.ts.
  unregister = approvalGate.register(teamDoor({} as never));
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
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
        { userId: OWNER, githubLogin: 'boss', orgRole: 'owner' as const, joinedAt: 0, access: [{ scope: 'instance' as const, projectId: null, role: 'owner' as const }] },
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
  doors = {
    spawn: vi.fn(() => Effect.succeed(jsonResponse({ success: true }, { status: 200 }))),
    message: vi.fn(async () => jsonResponse({ success: true }, { status: 200 })),
    stop: vi.fn(() => Effect.succeed(undefined)),
    audit: vi.fn((entry: Parameters<typeof appendTeamAudit>[0]) => appendTeamAudit(entry)),
  };
  _setTeamMemberRouteDepsForTests({
    hasGate: () => true,
    spawn: doors.spawn as never,
    message: doors.message as never,
    stop: doors.stop as never,
    appendTeamAudit: doors.audit as never,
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
  unregister();
  closeOverdeckDatabase();
  vi.restoreAllMocks();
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

  // AC member-actions.ac1
  it('keeps an editor\'s start for the owner, with a server-built text, and starts nothing (PAN-7885)', async () => {
    const editor = await memberBearer(TEAMMATE, ORG_A, 'mate');
    await membership.refreshNow();
    const res = await sendPost('/api/team/projects/alpha/issues/ALP-1/start', editor, { model: 'x', harness: 'codex', startedBy: 'operator:dashboard', issueId: 'BET-1' });
    expect(res.status).toBe(202);
    const [entry] = listLiveForeignMessages();
    expect(res.json).toEqual({ waiting: true, id: entry?.id, message: "Your message waits for octo-host's approval. No model has read it." });
    expect(entry).toMatchObject({
      door: 'team', writerId: TEAMMATE, writerName: 'mate', text: 'Start ALP-1.', placeLabel: expect.stringContaining('ALP-1'),
      payload: { kind: 'start', member: { userId: TEAMMATE, orgId: ORG_A, login: 'mate' }, projectKey: 'alpha', issueId: 'ALP-1', agentId: null, requestPath: '/api/team/projects/alpha/issues/ALP-1/start' },
    });
    expect(doors.spawn).not.toHaveBeenCalled();
  });

  it('starts and delivers at once for the operator, who never waits', async () => {
    const operator = { [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN };
    expect((await sendPost('/api/team/projects/alpha/issues/ALP-1/start', operator)).status).toBe(200);
    expect(doors.spawn).toHaveBeenCalledExactlyOnceWith({ body: { issueId: 'ALP-1' }, internalRequest: false, startedBy: 'operator:dashboard' });
    expect((await sendPost('/api/team/projects/alpha/agents/agent-alp-1/message', operator, { message: 'go on' })).status).toBe(200);
    expect(doors.message).toHaveBeenCalledExactlyOnceWith('agent-alp-1', 'go on', expect.objectContaining({ closesDecision: true }));
    expect(listLiveForeignMessages()).toEqual([]);
  });

  it('answers 429 to the sixth request that waits, 503 in a peer dashboard, and 500 when the gate fails', async () => {
    const editor = await memberBearer(TEAMMATE, ORG_A, 'mate');
    await membership.refreshNow();
    const say = (message: string) => sendPost('/api/team/projects/alpha/agents/agent-alp-1/message', editor, { message });
    for (let n = 1; n <= 5; n++) expect((await say(`message ${n}`)).status).toBe(202);
    expect(await say('message 6')).toEqual({ status: 429, json: { error: expect.stringContaining('5 messages waiting for octo-host'), code: 'writer_limit' } });
    _setTeamMemberRouteDepsForTests({ ...teamMemberRouteDeps(), hasGate: () => false });
    expect(await say('message 7')).toEqual({ status: 503, json: TEAM_PRIMARY_ONLY_BODY });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    _setTeamMemberRouteDepsForTests({ ...teamMemberRouteDeps(), hasGate: () => true, admit: async () => { throw new Error('the database is locked'); } });
    expect((await say('message 8')).status).toBe(500);
    expect(listLiveForeignMessages()).toHaveLength(5);
    expect(doors.message).not.toHaveBeenCalled();
  });

  // AC member-actions.ac2
  it('refuses a viewer\'s start with role-too-low and an issue of another project with no-project-context, calling no door', async () => {
    const viewer = await memberBearer(VIEWER, ORG_A, 'vee');
    const editor = await memberBearer(TEAMMATE, ORG_A, 'mate');
    await membership.refreshNow();
    const low = await sendPost('/api/team/projects/alpha/issues/ALP-1/start', viewer);
    expect(low.status).toBe(403);
    expect(low.json).toEqual({ error: 'team-forbidden', reason: 'role-too-low' });
    const other = await sendPost('/api/team/projects/alpha/issues/BET-1/start', editor);
    expect(other.status).toBe(403);
    expect(other.json).toEqual({ error: 'team-forbidden', reason: 'no-project-context' });
    expect(doors.spawn).not.toHaveBeenCalled();
  });

  // AC member-actions.ac3
  it('keeps an editor\'s plain message for the owner and refuses a slash command', async () => {
    const editor = await memberBearer(TEAMMATE, ORG_A, 'mate');
    await membership.refreshNow();
    const sent = await sendPost('/api/team/projects/alpha/agents/agent-alp-1/message', editor, { message: 'please rebase' });
    expect(sent).toMatchObject({ status: 202, json: { waiting: true } });
    expect(listLiveForeignMessages()).toEqual([expect.objectContaining({ text: 'please rebase', payload: expect.objectContaining({ kind: 'message', agentId: 'agent-alp-1', issueId: 'ALP-1' }) })]);
    const slash = await sendPost('/api/team/projects/alpha/agents/agent-alp-1/message', editor, { message: '  /reload' });
    expect(slash.status).toBe(403);
    expect(slash.json).toEqual({ error: 'team-forbidden', reason: 'composer-command' });
    expect(listLiveForeignMessages()).toHaveLength(1);
    expect(doors.message).not.toHaveBeenCalled();
  });

  // AC member-actions.ac4
  it('refuses an editor\'s stop and lets an owner stop once', async () => {
    const editor = await memberBearer(TEAMMATE, ORG_A, 'mate');
    const owner = await memberBearer(OWNER, ORG_A, 'boss');
    await membership.refreshNow();
    const refused = await sendPost('/api/team/projects/alpha/agents/agent-alp-1/stop', editor);
    expect(refused.status).toBe(403);
    expect(refused.json).toEqual({ error: 'team-forbidden', reason: 'role-too-low' });
    expect(doors.stop).not.toHaveBeenCalled();
    const stopped = await sendPost('/api/team/projects/alpha/agents/agent-alp-1/stop', owner);
    expect(stopped.status).toBe(200);
    expect(doors.stop).toHaveBeenCalledTimes(1);
    expect(doors.stop).toHaveBeenCalledWith('agent-alp-1');
  });

  // AC member-actions.ac5
  it('answers 503 audit-unavailable and starts nothing when the intent line cannot be written; a start writes pending then allowed', async () => {
    const editor = await memberBearer(TEAMMATE, ORG_A, 'mate');
    await membership.refreshNow();
    doors.audit.mockRejectedValueOnce(new Error('EIO'));
    const failed = await sendPost('/api/team/projects/alpha/issues/ALP-1/start', editor);
    expect(failed.status).toBe(503);
    expect(failed.json).toEqual({ error: 'audit-unavailable' });
    expect(listLiveForeignMessages()).toEqual([]);

    expect((await sendPost('/api/team/projects/alpha/issues/ALP-1/start', editor)).status).toBe(202);
    const lines = (await readTeamAudit({ projectKey: 'alpha', limit: 10 })).reverse();
    expect(lines.map((line) => [line.action, line.outcome, line.status ?? null])).toEqual([['team.start', 'pending', null], ['team.start', 'allowed', 202]]);
    expect(lines[0]!.requestId).toBeDefined();
    expect(lines[1]!.requestId).toBe(lines[0]!.requestId);
  });

  it('refuses a cookie-borne member mutation without a CSRF token before authorizing', async () => {
    const editor = await memberBearer(TEAMMATE, ORG_A, 'mate');
    await membership.refreshNow();
    const token = editor.authorization!.replace('Bearer ', '');
    const res = await sendPost('/api/team/projects/alpha/issues/ALP-1/start', { cookie: `overdeck_device=${token}` });
    expect(res.status).toBe(403);
    expect(res.json).toEqual({ error: 'Invalid CSRF token' });
    expect(doors.spawn).not.toHaveBeenCalled();
  });

  it('answers 400 to a Bearer start without a JSON content type and starts nothing', async () => {
    const editor = await memberBearer(TEAMMATE, ORG_A, 'mate');
    await membership.refreshNow();
    const req = HttpServerRequest.fromWeb(new Request('http://localhost/api/team/projects/alpha/issues/ALP-1/start', { method: 'POST', headers: editor }));
    const response = await Effect.runPromise(
      Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(teamMemberRouteLayer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, req))) as Effect.Effect<HttpServerResponse.HttpServerResponse>,
    );
    expect(response.status).toBe(400);
    expect(await HttpServerResponse.toWeb(response).json()).toEqual({ error: 'Content-Type must be application/json' });
    expect(doors.spawn).not.toHaveBeenCalled();
  });
});
