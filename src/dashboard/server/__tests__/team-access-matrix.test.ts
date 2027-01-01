/**
 * PAN-630 access matrix (campaign AC-1 and AC-2, epic AC-9). Two orgs: A shares project `alpha` (A1), B shares
 * `beta` (B1). Three member credentials in a temp registry: an A viewer, an A editor and a B owner. Requests run
 * through the real remote request gate (with the team member fence), the real teammate routes and the real approval
 * gate, where a teammate's start and message wait for the owner (PAN-7885); the spawn, message and stop doors and the
 * event store are stubbed. The terminal side drives the real
 * `authorizeMemberTerminalUpgrade` and `trackDeviceSocket` with a stand-in socket. Requests carry
 * `Authorization: Bearer` and no `Origin`, as the CLI transport does, from a LAN peer.
 */
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { writesHaveEnded } from '../../../../tests/helpers/writes-have-ended.js';
import type { StoredEvent } from '../event-store.js';

const stubStore = vi.hoisted(() => ({
  subscribers: new Set<(event: unknown) => void>(),
}));

vi.mock('../event-store.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../event-store.js')>()),
  getEventStore: () => ({
    subscribe: (fn: (event: unknown) => void) => {
      stubStore.subscribers.add(fn);
      return () => {
        stubStore.subscribers.delete(fn);
      };
    },
    readFrom: () => [],
    getLatestSequence: () => 0,
  }),
}));
vi.mock('../services/agent-output-service.js', () => ({ retainAllAgentOutputInterest: () => () => undefined }));
vi.mock('../services/approval-gate-facts.js', () => ({
  describeTarget: (target: object) => ({ ...target, issueTitle: null, issueUrl: null, conversationTitle: null, projectName: null, ended: false, model: null, plan: null }),
  othersCanWrite: async () => true,
}));
vi.mock('../channel-listener.js', () => ({ closeChannelsForPeer: vi.fn(() => 0) }));

const { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken, listActiveRecordsOfKind, revokeAccessToken } = await import('../../../lib/access-tokens.js');
const { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } = await import('../../../lib/internal-token.js');
const { _resetTeamAuditForTests, readTeamAudit, teamAuditPath } = await import('../../../lib/teams/team-audit.js');
const { _resetDashboardSessionTokenForTests, dashboardSessionCookieHeader } = await import('../routes/dashboard-auth.js');
const { remoteGateRejection, remoteRequestGateLayer } = await import('../remote-request-gate.js');
const { _setTeamMemberRouteDepsForTests, teamMemberRouteLayer } = await import('../routes/team-member.js');
const { createTeamMembership, TEAM_MEMBERSHIP_REFRESH_MS } = await import('../services/team-membership.js');
const { authorizeMemberTerminalUpgrade, trackDeviceSocket } = await import('../ws-auth.js');
const { registerRevocationClosers } = await import('../ws-rpc-auth.js');
const { jsonResponse } = await import('../http-helpers.js');
const { closeOverdeckDatabase } = await import('../../../lib/overdeck/infra.js');
const { approvalGate } = await import('../services/approval-gate.js');
const { teamDoor, teamMessagesOf } = await import('../services/team-door.js');
type TeamAccessDeps = import('../team-access.js').TeamAccessDeps;
type OrgMember = import('../../../lib/account/teams-client.js').OrgMember;

const INTERNAL_TOKEN = 'team-matrix-internal-token';
const LAN_PEER = '192.0.2.44';
const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const A_VIEWER = '11111111-1111-4111-8111-111111111111';
const A_EDITOR = '22222222-2222-4222-8222-222222222222';
const B_OWNER = '33333333-3333-4333-8333-333333333333';
const LINKS = {
  alpha: { orgId: ORG_A, projectId: 'p-alpha', linkedAt: '2026-12-01T00:00:00Z' },
  beta: { orgId: ORG_B, projectId: 'p-beta', linkedAt: '2026-12-01T00:00:00Z' },
};
const ISSUE_PROJECT: Record<string, string> = { 'ALP-1': 'alpha', 'BET-1': 'beta' };
const AGENT_ISSUE: Record<string, string> = { 'agent-alp-1': 'ALP-1', 'agent-bet-1': 'BET-1' };

function member(userId: string, login: string, role: 'viewer' | 'editor' | 'owner', scope: 'instance' | 'project', projectId: string | null): OrgMember {
  return { userId, githubLogin: login, orgRole: 'member', joinedAt: 0, access: [{ scope, projectId, role }] };
}

const app = Layer.mergeAll(remoteRequestGateLayer, teamMemberRouteLayer);
const originalHome = process.env.OVERDECK_HOME;
let home: string;
let orgMembers: Record<string, OrgMember[]>;
let getOrg: ReturnType<typeof vi.fn>;
let membership: ReturnType<typeof createTeamMembership>;
let accessDeps: TeamAccessDeps;
let doors: { spawn: ReturnType<typeof vi.fn>; message: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> };
let unregisterClosers: () => void;
let unregisterDoor: () => void;
let creds: Record<'viewer' | 'editor' | 'owner', { headers: Record<string, string>; tokenId: string }>;

function makeRequest(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  return HttpServerRequest.fromWeb(new Request(`http://dashboard.test${path}`, {
    method,
    headers: body === undefined ? headers : { 'content-type': 'application/json', ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  })).modify({ remoteAddress: Option.some(LAN_PEER) });
}

async function send(method: string, path: string, headers: Record<string, string>, body?: unknown) {
  const request = makeRequest(method, path, headers, body);
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(app),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  )) as Effect.Effect<HttpServerResponse.HttpServerResponse>);
  return { status: response.status, web: HttpServerResponse.toWeb(response) };
}

async function status(method: string, path: string, headers: Record<string, string>, body?: unknown): Promise<number> {
  const res = await send(method, path, headers, body);
  await res.web.body?.cancel().catch(() => undefined);
  return res.status;
}

function terminal(headers: Record<string, string>, session: string) {
  return authorizeMemberTerminalUpgrade(headers, 'GET', null, session, accessDeps);
}

async function memberCredential(userId: string, login: string, orgId: string) {
  const { token, record } = await createAccessToken({ name: `Teammate ${login}`, kind: 'member', scopes: [], memberUserId: userId, memberLogin: login, orgId });
  return { headers: { authorization: `Bearer ${token}` }, tokenId: record.id };
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
  vi.setSystemTime(new Date('2026-12-14T00:00:00Z'));
  closeOverdeckDatabase();
  home = await mkdtemp(join(tmpdir(), 'pan-630-matrix-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
  _resetTeamAuditForTests();
  stubStore.subscribers.clear();
  unregisterClosers = registerRevocationClosers();
  unregisterDoor = approvalGate.register(teamDoor({} as never));
  orgMembers = {
    [ORG_A]: [member(A_VIEWER, 'vee', 'viewer', 'project', 'p-alpha'), member(A_EDITOR, 'eddie', 'editor', 'instance', null)],
    [ORG_B]: [member(B_OWNER, 'olga', 'owner', 'instance', null)],
  };
  getOrg = vi.fn(async (_base: string, _token: string, orgId: string) => ({
    ok: true as const,
    value: { org: { orgId, name: 'Team', createdBy: A_EDITOR, createdAt: 0 }, projects: [], members: orgMembers[orgId] ?? [] },
  }));
  membership = createTeamMembership({
    listMemberRecords: () => listActiveRecordsOfKind('member').map((r) => ({ id: r.id, memberUserId: r.memberUserId!, memberLogin: r.memberLogin!, orgId: r.orgId! })),
    readTeamLinks: async () => LINKS,
    readAccount: async () => ({ baseUrl: 'https://overdeck.example', accessToken: `odd_${'a'.repeat(64)}` }),
    getOrg: getOrg as never,
    revokeAccessToken,
    closeDeviceConnections: (await import('../device-connections.js')).closeDeviceConnections,
    appendTeamAudit: (await import('../../../lib/teams/team-audit.js')).appendTeamAudit,
    now: () => Date.now(),
  });
  accessDeps = {
    effectiveRole: (orgId, userId, projectKey) => membership.effectiveRole(orgId, userId, projectKey),
    projectExists: (projectKey) => projectKey in LINKS,
    issueProject: (issueId) => ISSUE_PROJECT[issueId] ?? null,
    agentIssue: (agentId) => AGENT_ISSUE[agentId] ?? null,
  };
  doors = {
    spawn: vi.fn(() => Effect.succeed(jsonResponse({ success: true }, { status: 200 }))),
    message: vi.fn(async () => jsonResponse({ success: true }, { status: 200 })),
    stop: vi.fn(() => Effect.succeed(undefined)),
  };
  _setTeamMemberRouteDepsForTests({
    accessDeps: () => accessDeps,
    membership: () => membership,
    readTeamLinks: async () => LINKS,
    hasGate: () => true,
    hostLogin: async () => 'octo-host',
    projectName: (projectKey) => (projectKey in LINKS ? projectKey.toUpperCase() : null),
    openIssues: () => [{ identifier: 'ALP-1', title: 'A', status: 'Todo' }, { identifier: 'BET-1', title: 'B', status: 'Todo' }],
    issueProject: (issueId) => ISSUE_PROJECT[issueId] ?? null,
    listAgents: () => [],
    spawn: doors.spawn as never,
    message: doors.message as never,
    stop: doors.stop as never,
  });
});

afterEach(async () => {
  membership.stop();
  unregisterClosers();
  await approvalGate.idle();
  unregisterDoor();
  _setTeamMemberRouteDepsForTests();
  vi.useRealTimers();
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  // `stop` ends connections, and the team log notes it.
  await writesHaveEnded();
  closeOverdeckDatabase();
  await rm(home, { recursive: true, force: true });
});

async function withMembers(): Promise<void> {
  creds = {
    viewer: await memberCredential(A_VIEWER, 'vee', ORG_A),
    editor: await memberCredential(A_EDITOR, 'eddie', ORG_A),
    owner: await memberCredential(B_OWNER, 'olga', ORG_B),
  };
  await membership.refreshNow();
}

describe('access applies the configured behavior', () => {
  // AC access-matrix.ac1: the D-6 table over HTTP, events and terminal, for A1 and B1.
  it('answers every D-6 route for each credential exactly as the role table says', async () => {
    await withMembers();
    const base = (project: string) => `/api/team/projects/${project}`;
    const expected: Record<'viewer' | 'editor' | 'owner', Record<string, number>> = {
      viewer: { me: 200, readA: 200, readB: 403, startA: 403, startB: 403, messageA: 403, messageB: 403, stopA: 403, stopB: 403, termA: 403, termB: 403 },
      editor: { me: 200, readA: 200, readB: 403, startA: 202, startB: 403, messageA: 202, messageB: 403, stopA: 403, stopB: 403, termA: 200, termB: 403 },
      owner: { me: 200, readA: 403, readB: 200, startA: 403, startB: 202, messageA: 403, messageB: 202, stopA: 403, stopB: 200, termA: 403, termB: 200 },
    };
    for (const role of ['viewer', 'editor', 'owner'] as const) {
      const { headers } = creds[role];
      const actual = {
        me: await status('GET', '/api/team/me', headers),
        readA: Math.max(await status('GET', `${base('alpha')}/work`, headers), await status('GET', `${base('alpha')}/events`, headers)),
        readB: Math.max(await status('GET', `${base('beta')}/work`, headers), await status('GET', `${base('beta')}/events`, headers)),
        startA: await status('POST', `${base('alpha')}/issues/ALP-1/start`, headers, {}),
        startB: await status('POST', `${base('beta')}/issues/BET-1/start`, headers, {}),
        messageA: await status('POST', `${base('alpha')}/agents/agent-alp-1/message`, headers, { message: 'hi' }),
        messageB: await status('POST', `${base('beta')}/agents/agent-bet-1/message`, headers, { message: 'hi' }),
        stopA: await status('POST', `${base('alpha')}/agents/agent-alp-1/stop`, headers, {}),
        stopB: await status('POST', `${base('beta')}/agents/agent-bet-1/stop`, headers, {}),
        termA: (() => { const t = terminal(headers, 'agent-alp-1'); return t.ok ? 200 : t.status; })(),
        termB: (() => { const t = terminal(headers, 'agent-bet-1'); return t.ok ? 200 : t.status; })(),
      };
      expect(actual, role).toEqual(expected[role]);
    }
    // 202 is a request that waits: nothing started and no agent read a word (PAN-7885).
    expect(doors.spawn).not.toHaveBeenCalled();
    expect(doors.message).not.toHaveBeenCalled();
    // The B owner is refused on A1 because A1 is not shared with its org.
    const refused = await send('GET', '/api/team/projects/alpha/work', creds.owner.headers);
    expect(await refused.web.json()).toEqual({ error: 'team-forbidden', reason: 'not-shared' });
  });

  it('refuses every member credential on three non-member routes at the gate', async () => {
    await withMembers();
    for (const role of ['viewer', 'editor', 'owner'] as const) {
      for (const [method, path] of [['GET', '/api/issues'], ['POST', '/api/issues/PAN-1/deep-wipe'], ['GET', '/api/projects/alpha/team']] as const) {
        expect(remoteGateRejection(makeRequest(method, path, creds[role].headers)), `${role} ${method} ${path}`).toEqual({ status: 403, code: 'team-route-not-shared' });
      }
    }
  });

  // AC access-matrix.ac2
  it('ends the A editor\'s event stream and terminal when it leaves the org, and its next request answers 401', async () => {
    await withMembers();
    membership.start();
    const stream = await send('GET', '/api/team/projects/alpha/events', creds.editor.headers);
    expect(stream.status).toBe(200);
    const reader = stream.web.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toContain(': connected');

    const upgrade = terminal(creds.editor.headers, 'agent-alp-1');
    expect(upgrade.ok).toBe(true);
    const socket = { close: vi.fn(), once: vi.fn() };
    if (upgrade.ok) trackDeviceSocket(upgrade.credential, socket);

    orgMembers[ORG_A] = orgMembers[ORG_A]!.filter((m) => m.userId !== A_EDITOR);
    await vi.advanceTimersByTimeAsync(TEAM_MEMBERSHIP_REFRESH_MS);
    await membership.refreshNow();

    expect(socket.close).toHaveBeenCalledWith(4401, 'device revoked');
    // The fake 30 s advance also fired keepalive comments; the stream must end after them.
    let ended = false;
    for (let i = 0; i < 10 && !ended; i += 1) {
      const next = await reader.read();
      if (next.done) ended = true;
      else expect(new TextDecoder().decode(next.value)).not.toContain('event:');
    }
    expect(ended).toBe(true);
    expect(await status('GET', '/api/team/me', creds.editor.headers)).toBe(401);
    expect(await status('GET', '/api/team/me', creds.viewer.headers)).toBe(200);
  });

  // AC access-matrix.ac5
  it('gives a root session and the internal token today\'s answers when no member record exists', async () => {
    const rootCookie = dashboardSessionCookieHeader({ secure: false }).split(';')[0]!;
    for (const headers of [{ [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN }, { cookie: rootCookie }]) {
      for (const [method, path] of [['GET', '/api/issues'], ['POST', '/api/issues/PAN-1/deep-wipe'], ['GET', '/api/projects/alpha/team'], ['GET', '/events/stream']] as const) {
        expect(remoteGateRejection(makeRequest(method, path, headers)), `${method} ${path}`).toBeNull();
      }
      expect(await status('GET', '/api/team/me', headers)).toBe(200);
      expect(await status('GET', '/api/team/projects/alpha/work', headers)).toBe(200);
    }
    await membership.refreshNow();
    expect(getOrg).not.toHaveBeenCalled();
    expect(await readTeamAudit({ limit: 10 })).toEqual([]);
  });
});

describe('access preserves state on refusal or retry', () => {
  // AC access-matrix.ac3
  it('calls the spawn door zero times for a refused start sent twice, with two denied lines of consecutive seq', async () => {
    await withMembers();
    expect(await status('POST', '/api/team/projects/alpha/issues/ALP-1/start', creds.viewer.headers, {})).toBe(403);
    expect(await status('POST', '/api/team/projects/alpha/issues/ALP-1/start', creds.viewer.headers, {})).toBe(403);
    expect(doors.spawn).not.toHaveBeenCalled();
    const lines = (await readTeamAudit({ limit: 10 })).reverse();
    expect(lines.map((line) => line.outcome)).toEqual(['denied', 'denied']);
    expect(lines[1]!.seq).toBe(lines[0]!.seq + 1);
  });

  // AC access-matrix.ac4
  it('keeps an allowed message sent twice as one waiting request, each try with its own pending and allowed lines, never rewriting the first', async () => {
    await withMembers();
    expect(await status('POST', '/api/team/projects/alpha/agents/agent-alp-1/message', creds.editor.headers, { message: 'one' })).toBe(202);
    await readTeamAudit({ limit: 1 });
    const firstRaw = (await readFile(teamAuditPath(), 'utf8')).split('\n').filter(Boolean);
    expect(await status('POST', '/api/team/projects/alpha/agents/agent-alp-1/message', creds.editor.headers, { message: 'one' })).toBe(202);
    // The gate counts the same words as a repeat of the request that waits.
    expect(teamMessagesOf({ userId: A_EDITOR, orgId: ORG_A }, 'alpha').map(({ text, state }) => [text, state])).toEqual([['one', 'waits']]);
    expect(doors.message).not.toHaveBeenCalled();

    await readTeamAudit({ limit: 1 });
    const allRaw = (await readFile(teamAuditPath(), 'utf8')).split('\n').filter(Boolean);
    expect(allRaw.slice(0, firstRaw.length)).toEqual(firstRaw);
    const lines = (await readTeamAudit({ limit: 10 })).reverse();
    expect(lines.map((line) => line.outcome)).toEqual(['pending', 'allowed', 'pending', 'allowed']);
    expect(lines[0]!.requestId).toBe(lines[1]!.requestId);
    expect(lines[2]!.requestId).toBe(lines[3]!.requestId);
    expect(lines[0]!.requestId).not.toBe(lines[2]!.requestId);
    expect(JSON.stringify(lines)).not.toContain('one');
  });

  it('appends one denied line and creates nothing for a revoked credential\'s request', async () => {
    await withMembers();
    await revokeAccessToken(creds.editor.tokenId);
    expect(await status('POST', '/api/team/projects/alpha/issues/ALP-1/start', creds.editor.headers, {})).toBe(401);
    expect(doors.spawn).not.toHaveBeenCalled();
    const lines = await readTeamAudit({ limit: 10 });
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({ outcome: 'denied', status: 401, reason: 'revoked', tokenId: creds.editor.tokenId, path: '/api/team/projects/alpha/issues/ALP-1/start' });
  });
});

// Keep the StoredEvent type import referenced for the stubbed store's shape.
export type _MatrixEvent = StoredEvent;
