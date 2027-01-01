/**
 * PAN-6520 member-routes: GET /api/team/projects/:projectKey/queue, POST …/issues/:issueId/answer and
 * POST …/issues/:issueId/owner, with the real access-token registry and auth helpers (member Bearer tokens and the
 * internal token), stubbed access facts, and injected factory-queue doors (an in-memory ownership store, an audit
 * collector and a stub answer door).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../../lib/access-tokens.js';
import type { PendingQuestion } from '../../../../lib/agent-enrichment.js';
import type { AgentState } from '../../../../lib/agents/agent-state-read.js';
import { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } from '../../../../lib/internal-token.js';
import type { TeamAuditEntry } from '../../../../lib/teams/team-audit.js';
import type { TeamLink } from '../../../../lib/teams/team-links.js';
import type { WorkOwner, WorkOwnershipRecord } from '../../../../lib/teams/work-ownership.js';
import { _resetFactoryQueueForTests, transferOwnership, type FactoryQueueDeps } from '../../services/factory-queue.js';
import type { AccessRole, TeamAccessDeps } from '../../team-access.js';
import { _resetDashboardSessionTokenForTests } from '../dashboard-auth.js';
import { _setTeamMemberRouteDepsForTests } from '../team-member.js';
import { _setTeamQueueRouteDepsForTests, teamQueueRouteLayer } from '../team-queue.js';

const INTERNAL_TOKEN = 'team-queue-route-internal-token';
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const VIEWER = '11111111-1111-4111-8111-111111111111';
const EDITOR = '22222222-2222-4222-8222-222222222222';
const ROLES = new Map<string, AccessRole>([[VIEWER, 'viewer'], [EDITOR, 'editor']]);
const LINKS: Record<string, TeamLink> = { alpha: { orgId: ORG, projectId: 'p-alpha', linkedAt: '2026-12-01T00:00:00Z' } };
const AGENTS = [{ id: 'agent-alp-1', issueId: 'ALP-1', role: 'work', status: 'running' } as AgentState];
const PENDING: PendingQuestion[] = [{ toolId: 'toolu_1', timestamp: '2026-12-14T00:00:00Z', questions: [{ question: 'Ship?', header: 'Ship', multiSelect: false, options: [{ label: 'Yes', description: '' }] }] }];

const originalHome = process.env.OVERDECK_HOME;
let home: string;
let peer: boolean;
let audit: TeamAuditEntry[];
let store: Map<string, WorkOwnershipRecord>;
let memberRecords: Array<{ id: string; memberUserId: string; orgId: string }>;
let answerDoor: ReturnType<typeof vi.fn>;

const effectiveRole = (orgId: string, userId: string, projectKey: string) => ({
  fresh: true as const,
  linked: LINKS[projectKey]?.orgId === orgId,
  role: LINKS[projectKey]?.orgId === orgId ? ROLES.get(userId) ?? null : null,
});

const accessDeps = (): TeamAccessDeps => ({
  effectiveRole,
  projectExists: (projectKey) => projectKey === 'alpha',
  issueProject: (issueId) => (issueId.toUpperCase().startsWith('ALP-') ? 'alpha' : null),
  agentIssue: (agentId) => AGENTS.find((a) => a.id === agentId)?.issueId ?? null,
});

function queueDeps(): FactoryQueueDeps {
  let chain: Promise<unknown> = Promise.resolve();
  return {
    accessDeps,
    membership: () => ({ effectiveRole, isFresh: () => true, loginOf: (_o, userId) => (userId === EDITOR ? 'mate' : 'vee'), refreshNow: async () => undefined, invalidate: () => undefined, stop: () => undefined }),
    liveMemberRecords: () => memberRecords,
    readTeamLinks: async () => LINKS,
    hostLogin: async () => 'octo-host',
    openIssues: () => [{ identifier: 'ALP-1', title: 'Alpha one', status: 'In Progress' }],
    issueProject: (issueId) => accessDeps().issueProject(issueId),
    listAgents: () => AGENTS,
    agentState: (agentId) => AGENTS.find((a) => a.id === agentId) ?? null,
    messagesOf: () => [],
    pendingQuestions: async () => PENDING,
    readOwnership: async (_p, issueId) => store.get(issueId.toUpperCase()) ?? null,
    readProjectOwnership: async () => Object.fromEntries(store),
    peekOwnership: (_p, issueId) => store.get(issueId.toUpperCase()) ?? null,
    updateOwnership: <T>(_p: string, issueId: string, decide: (current: WorkOwnershipRecord | null) => { next: { owner: WorkOwner | null } | null; result: T }) => {
      const run = chain.then(async () => {
        const current = store.get(issueId.toUpperCase()) ?? null;
        const { next, result } = decide(current);
        if (next) store.set(issueId.toUpperCase(), { owner: next.owner, revision: (current?.revision ?? 0) + 1, updatedAt: 'now' });
        return result;
      });
      chain = run.catch(() => undefined);
      return run;
    },
    appendTeamAudit: async (entry) => {
      audit.push(entry);
    },
    now: () => Date.now(),
    isPeer: () => peer,
  };
}

async function request(method: 'GET' | 'POST', path: string, headers: Record<string, string>, body?: unknown) {
  const init: RequestInit = { method, headers: { ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), ...headers } };
  if (method === 'POST') init.body = JSON.stringify(body ?? {});
  const req = HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
  const response = await Effect.runPromise(
    Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(teamQueueRouteLayer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, req))) as Effect.Effect<HttpServerResponse.HttpServerResponse>,
  );
  const text = await HttpServerResponse.toWeb(response).text();
  return { status: response.status, headers: response.headers, json: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

async function memberBearer(userId: string, login: string): Promise<Record<string, string>> {
  const { token, record } = await createAccessToken({ name: `Teammate ${login}`, kind: 'member', scopes: [], memberUserId: userId, memberLogin: login, orgId: ORG });
  memberRecords.push({ id: record.id, memberUserId: userId, orgId: ORG });
  return { authorization: `Bearer ${token}` };
}

const OPERATOR = { [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN };
const ANSWER = '/api/team/projects/alpha/issues/ALP-1/answer';
const OWNER = '/api/team/projects/alpha/issues/ALP-1/owner';
const QUEUE = '/api/team/projects/alpha/queue';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-6520-team-queue-route-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
  _resetFactoryQueueForTests();
  peer = false;
  audit = [];
  store = new Map();
  memberRecords = [];
  answerDoor = vi.fn(async () => ({ body: { success: true } }));
  _setTeamMemberRouteDepsForTests({ accessDeps, appendTeamAudit: async (entry) => { audit.push(entry); } });
  _setTeamQueueRouteDepsForTests({ queueDeps, answerDoor: answerDoor as never });
});

afterEach(async () => {
  _setTeamMemberRouteDepsForTests();
  _setTeamQueueRouteDepsForTests();
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('shared-queue routes (PAN-6520)', () => {
  // AC member-routes.ac2
  it("answers a viewer's queue read with canAnswer false and no-store, and refuses its answer with one denied line", async () => {
    const viewer = await memberBearer(VIEWER, 'vee');
    const read = await request('GET', QUEUE, viewer);
    expect(read.status).toBe(200);
    expect(read.headers['cache-control']).toBe('no-store');
    expect(read.json).toMatchObject({ projectKey: 'alpha', role: 'viewer', canAnswer: false, tasks: [{ issueId: 'ALP-1', decisions: [{ decisionId: 'toolu_1' }] }] });

    const refused = await request('POST', ANSWER, viewer, { agentId: 'agent-alp-1', decisionId: 'toolu_1', ownerRevision: 0, answers: ['Yes'] });
    expect(refused.status).toBe(403);
    expect(refused.json).toEqual({ error: 'team-forbidden', reason: 'role-too-low' });
    await vi.waitFor(() => expect(audit).toHaveLength(1));
    expect(audit[0]).toMatchObject({ outcome: 'denied', reason: 'role-too-low', agentId: 'agent-alp-1', issueId: 'ALP-1' });
    expect(answerDoor).not.toHaveBeenCalled();
  });

  // AC member-routes.ac3
  it("refuses an editor's slash answer, rejects malformed bodies without a line, and delivers a valid answer exactly", async () => {
    const editor = await memberBearer(EDITOR, 'mate');
    const slash = await request('POST', ANSWER, editor, { agentId: 'agent-alp-1', decisionId: 'toolu_1', ownerRevision: 0, answers: ['/clear'] });
    expect(slash.status).toBe(403);
    expect(slash.json).toEqual({ error: 'team-forbidden', reason: 'composer-command' });
    expect(audit).toEqual([expect.objectContaining({ action: 'queue.answer', outcome: 'denied', reason: 'composer-command', decisionId: 'toolu_1' })]);

    audit = [];
    expect((await request('POST', ANSWER, editor, { agentId: 'agent-alp-1', ownerRevision: 0, answers: ['Yes'] })).status).toBe(400);
    expect((await request('POST', ANSWER, editor, { agentId: 'agent-alp-1', decisionId: 'toolu_1', ownerRevision: 0, answers: [] })).status).toBe(400);
    expect((await request('POST', ANSWER, editor, { agentId: 'agent-alp-1', decisionId: 'toolu_1', ownerRevision: -1, answers: ['Yes'] })).status).toBe(400);
    expect(audit).toEqual([]);

    const ok = await request('POST', ANSWER, editor, { agentId: 'agent-alp-1', decisionId: 'toolu_1', ownerRevision: 0, answers: ['Yes'] });
    expect(ok.status).toBe(200);
    expect(ok.headers['cache-control']).toBe('no-store');
    expect(ok.json).toMatchObject({ success: true, ownership: { owner: { kind: 'member', userId: EDITOR, login: 'mate' }, ownerRevision: 1 } });
    expect(answerDoor).toHaveBeenCalledTimes(1);
    expect(answerDoor).toHaveBeenCalledWith('agent-alp-1', { answers: ['Yes'], toolUseId: 'toolu_1' }, { exactToolUseId: true });
    expect(store.get('ALP-1')).toMatchObject({ owner: { kind: 'member', userId: EDITOR }, revision: 1 });
  });

  // AC member-routes.ac4
  it('passes the internal token to transferOwnership as the operator, and rejects a malformed owner body', async () => {
    const transfer = vi.fn(transferOwnership);
    _setTeamQueueRouteDepsForTests({ queueDeps, answerDoor: answerDoor as never, transferOwnership: transfer });
    const res = await request('POST', OWNER, OPERATOR, { expectedRevision: 0, owner: { kind: 'operator' } });
    expect(res.status).toBe(200);
    expect(transfer).toHaveBeenCalledTimes(1);
    expect(transfer.mock.calls[0]![0]).toEqual({ kind: 'operator' });
    expect(transfer.mock.calls[0]![2]).toMatchObject({ expectedRevision: 0, owner: { kind: 'operator' }, requestPath: OWNER });
    expect(store.get('ALP-1')).toMatchObject({ owner: { kind: 'operator' }, revision: 1 });

    expect((await request('POST', OWNER, OPERATOR, { expectedRevision: 1, owner: { kind: 'admin' } })).status).toBe(400);
    expect((await request('POST', OWNER, OPERATOR, { owner: null })).status).toBe(400);
    expect(transfer).toHaveBeenCalledTimes(1);
  });

  // AC member-routes.ac4
  it('answers 503 team-primary-only on every route in a peer process', async () => {
    peer = true;
    const editor = await memberBearer(EDITOR, 'mate');
    for (const res of [
      await request('GET', QUEUE, editor),
      await request('POST', ANSWER, editor, { agentId: 'agent-alp-1', decisionId: 'toolu_1', ownerRevision: 0, answers: ['Yes'] }),
      await request('POST', OWNER, OPERATOR, { expectedRevision: 0, owner: null }),
    ]) {
      expect(res.status).toBe(503);
      expect(res.json).toMatchObject({ code: 'team-primary-only' });
    }
    expect(answerDoor).not.toHaveBeenCalled();
    expect(audit).toEqual([]);
    expect(store.size).toBe(0);
  });
});
