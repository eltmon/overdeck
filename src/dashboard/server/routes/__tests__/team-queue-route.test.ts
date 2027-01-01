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

import { eventually } from '../../../../../tests/helpers/eventually.js';
import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../../lib/access-tokens.js';
import type { PendingQuestion } from '../../../../lib/agent-enrichment.js';
import type { AgentState } from '../../../../lib/agents/agent-state-read.js';
import { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } from '../../../../lib/internal-token.js';
import { listLiveForeignMessages } from '../../../../lib/overdeck/foreign-message-records.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import type { TeamAuditEntry } from '../../../../lib/teams/team-audit.js';
import type { TeamLink } from '../../../../lib/teams/team-links.js';
import type { WorkOwner, WorkOwnershipRecord } from '../../../../lib/teams/work-ownership.js';
import { approvalGate } from '../../services/approval-gate.js';
import { _resetFactoryQueueForTests, submitDecisionAnswer, transferOwnership, type FactoryQueueDeps } from '../../services/factory-queue.js';
import { teamDoor } from '../../services/team-door.js';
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
let unregister: () => void;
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
  closeOverdeckDatabase();
  vi.spyOn(console, 'info').mockImplementation(() => undefined);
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
  // As `team-door-layer.ts` registers it, with the queue of this file behind it.
  unregister = approvalGate.register(teamDoor({
    accessDeps, liveMemberRecords: () => memberRecords, appendTeamAudit: async (entry) => { audit.push(entry); },
    start: async () => { throw new Error('no start here'); }, message: async () => { throw new Error('no message here'); },
    answer: ({ member, projectKey, issueId, agentId, decisionId, requestPath }, answers, answeredBy) => submitDecisionAnswer(
      { kind: 'member', ...member }, { projectKey, issueId, agentId, decisionId },
      { ownerRevision: null, requestPath, answerCount: answers.length, deliver: () => answerDoor(agentId, { answers, toolUseId: decisionId }, { exactToolUseId: true, answeredBy }) as never },
      queueDeps(),
    ),
  }));
});

afterEach(async () => {
  await approvalGate.idle();
  unregister();
  closeOverdeckDatabase();
  vi.restoreAllMocks();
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
    await eventually(() => expect(audit).toHaveLength(1));
    expect(audit[0]).toMatchObject({ outcome: 'denied', reason: 'role-too-low', agentId: 'agent-alp-1', issueId: 'ALP-1' });
    expect(answerDoor).not.toHaveBeenCalled();
  });

  // AC member-routes.ac3
  it("refuses an editor's slash answer, rejects malformed bodies without a line, and keeps a valid answer for the owner (PAN-7885)", async () => {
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
    expect(ok.status).toBe(202);
    expect(ok.headers['cache-control']).toBe('no-store');
    const [entry] = listLiveForeignMessages();
    expect(ok.json).toEqual({ waiting: true, id: entry?.id, message: "Your message waits for octo-host's approval. No model has read it." });
    expect(entry).toMatchObject({ text: 'Yes', writerName: 'mate', context: { quoted: expect.stringContaining(PENDING[0]!.questions[0]!.question), quotedWriter: 'agent-alp-1' } });
    expect(audit).toEqual([expect.objectContaining({ action: 'queue.answer', outcome: 'allowed', status: 202, decisionId: 'toolu_1' })]);
    // Nothing is delivered and nobody owns the task: the operator can still answer.
    expect(answerDoor).not.toHaveBeenCalled();
    expect(store.size).toBe(0);

    audit = [];
    expect((await approvalGate.approve({ kind: 'root-session' } as never, entry!.id, { revision: entry!.revision })).status).toBe(200);
    expect(answerDoor).toHaveBeenCalledExactlyOnceWith('agent-alp-1', { answers: ['Yes'], toolUseId: 'toolu_1' }, { exactToolUseId: true, answeredBy: 'Teammate mate, approved by the owner of this Overdeck,' });
    expect(store.get('ALP-1')).toMatchObject({ owner: { kind: 'member', userId: EDITOR }, revision: 1 });
    await eventually(() => expect(audit).toHaveLength(3));
    expect(audit.map(({ action, outcome, actor }) => [action, outcome, actor.kind]).sort()).toEqual([['queue.answer', 'allowed', 'member'], ['queue.answer', 'pending', 'member'], ['queue.owner', 'allowed', 'member']]);
  });

  it("refuses an editor's answer at once when it cannot be given, and delivers the operator's at once (PAN-7885)", async () => {
    const editor = await memberBearer(EDITOR, 'mate');
    const say = (over: Record<string, unknown> = {}) => request('POST', ANSWER, editor, { agentId: 'agent-alp-1', decisionId: 'toolu_1', ownerRevision: 0, answers: ['Yes'], ...over });
    expect(await say({ decisionId: 'toolu_gone' })).toMatchObject({ status: 409, json: { code: 'decision-closed' } });
    expect(await say({ ownerRevision: 4 })).toMatchObject({ status: 409, json: { code: 'stale-revision' } });
    expect(await say({ answers: ['Yes', 'No'] })).toMatchObject({ status: 400, json: { code: 'answer-count' } });
    store.set('ALP-1', { owner: { kind: 'operator' }, revision: 1, updatedAt: 'now' });
    expect(await say({ ownerRevision: 1 })).toMatchObject({ status: 409, json: { code: 'owned-by-other' } });
    expect(audit.map(({ outcome, reason }) => [outcome, reason])).toEqual([['denied', 'decision-closed'], ['denied', 'stale-revision'], ['denied', 'answer-count'], ['denied', 'owned-by-other']]);
    expect(listLiveForeignMessages()).toEqual([]);

    const ok = await request('POST', ANSWER, OPERATOR, { agentId: 'agent-alp-1', decisionId: 'toolu_1', ownerRevision: 1, answers: ['Yes'] });
    expect(ok.status).toBe(200);
    expect(answerDoor).toHaveBeenCalledExactlyOnceWith('agent-alp-1', { answers: ['Yes'], toolUseId: 'toolu_1' }, { exactToolUseId: true });
    // Answered now, although the agent still lists it.
    expect(await say({ ownerRevision: 1 })).toMatchObject({ status: 409, json: { code: 'decision-closed' } });
    expect(listLiveForeignMessages()).toEqual([]);
  });

  it('a late yes delivers nothing when the operator answered while it waited (PAN-7885)', async () => {
    const editor = await memberBearer(EDITOR, 'mate');
    const body = { agentId: 'agent-alp-1', decisionId: 'toolu_1', ownerRevision: 0, answers: ['Yes'] };
    expect((await request('POST', ANSWER, editor, body)).status).toBe(202);
    expect((await request('POST', ANSWER, OPERATOR, body)).status).toBe(200);
    const [entry] = listLiveForeignMessages();
    expect(await approvalGate.approve({ kind: 'root-session' } as never, entry!.id, { revision: entry!.revision })).toMatchObject({
      status: 200, body: { nothingStarted: 'The question was already answered or withdrawn, so this answer was not used.' },
    });
    expect(answerDoor).toHaveBeenCalledTimes(1);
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
