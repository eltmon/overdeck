/**
 * PAN-6521 social-routes: R1-R7 with the real access-token registry and auth helpers (member Bearer tokens and the
 * internal token), stubbed access facts, the real factory-social functions and injected doors (an in-memory note
 * store and social file, an audit collector and an in-memory presence registry).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken } from '../../../../lib/access-tokens.js';
import { _resetInternalTokenCacheForTests, INTERNAL_TOKEN_HEADER } from '../../../../lib/internal-token.js';
import type { TeamAuditEntry } from '../../../../lib/teams/team-audit.js';
import type { TeamLink } from '../../../../lib/teams/team-links.js';
import type { TeamNote, TeamSocialFile } from '../../../../lib/teams/team-social.js';
import type { FactorySocialDeps } from '../../services/factory-social.js';
import { createTeamPresence, type TeamPresence } from '../../services/team-presence.js';
import type { AccessRole, TeamAccessDeps } from '../../team-access.js';
import { _resetDashboardSessionTokenForTests, rejectUnauthorizedDashboardRequest } from '../dashboard-auth.js';
import { _setTeamMemberRouteDepsForTests } from '../team-member.js';
import { _setTeamSocialRouteDepsForTests, teamSocialRouteLayer } from '../team-social.js';

const INTERNAL_TOKEN = 'team-social-route-internal-token';
const ORG = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const OTHER_ORG = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const VIEWER = '11111111-1111-4111-8111-111111111111';
const EDITOR = '22222222-2222-4222-8222-222222222222';
const OUTSIDER = '33333333-3333-4333-8333-333333333333';
const ROLES = new Map<string, AccessRole>([[VIEWER, 'viewer'], [EDITOR, 'editor'], [OUTSIDER, 'editor']]);
const LOGINS: Record<string, string> = { [VIEWER]: 'vee', [EDITOR]: 'mate', [OUTSIDER]: 'stranger' };
const LINKS: Record<string, TeamLink> = {
  alpha: { orgId: ORG, projectId: 'p-alpha', linkedAt: '2026-12-01T00:00:00Z' },
  beta: { orgId: OTHER_ORG, projectId: 'p-beta', linkedAt: '2026-12-01T00:00:00Z' },
};
const CLIENT_ID = '0f8fad5b-d9cb-469f-a165-70867728950e';

const originalHome = process.env.OVERDECK_HOME;
let home: string;
let peer: boolean;
let fresh: boolean;
let audit: TeamAuditEntry[];
let notes: TeamNote[];
let social: TeamSocialFile;
let socialWrites: number;
let presence: TeamPresence;
let memberRecords: Array<{ id: string; memberUserId: string; orgId: string }>;
let ids: number;

function issueProject(issueId: string): string | null {
  const upper = issueId.toUpperCase();
  if (upper.startsWith('ALP-')) return 'alpha';
  if (upper.startsWith('BET-')) return 'beta';
  if (upper.startsWith('GAM-')) return 'gamma';
  return null;
}

const effectiveRole = (orgId: string, userId: string, projectKey: string) => {
  if (!fresh) return { fresh: false as const };
  const linked = LINKS[projectKey]?.orgId === orgId;
  return { fresh: true as const, linked, role: linked ? ROLES.get(userId) ?? null : null };
};

const accessDeps = (): TeamAccessDeps => ({
  effectiveRole,
  projectExists: (projectKey) => issueProject(`${projectKey.slice(0, 3)}-1`) === projectKey,
  issueProject,
  agentIssue: () => null,
});

function socialDeps(): FactorySocialDeps {
  return {
    membership: () => ({ effectiveRole, isFresh: () => fresh, loginOf: (_o, userId) => LOGINS[userId] ?? null, refreshNow: async () => undefined, invalidate: () => undefined, stop: () => undefined }),
    liveMemberRecords: () => memberRecords,
    readTeamLinks: async () => LINKS,
    hostLogin: async () => 'octo-host',
    issueProject,
    issueTitle: () => 'Alpha one',
    readTaskNotes: async (projectKey, issueId) => notes.filter((note) => note.projectKey === projectKey && note.issueId === issueId.toUpperCase()),
    findTeamNote: async (noteId) => notes.find((note) => note.id === noteId) ?? null,
    appendTeamNote: async (note) => {
      const existing = notes.find((stored) => stored.author === note.author && stored.clientNoteId === note.clientNoteId);
      if (existing) return { note: existing, duplicate: true };
      const stored: TeamNote = { v: 1, ...note };
      notes.push(stored);
      return { note: stored, duplicate: false };
    },
    readTeamSocial: async () => structuredClone(social),
    updateTeamSocial: async (decide) => {
      const { next, result } = decide(structuredClone(social));
      if (next !== null) {
        social = structuredClone(next);
        socialWrites += 1;
      }
      return result;
    },
    appendTeamAudit: async (entry) => {
      audit.push(entry);
    },
    presence: () => presence,
    now: () => Date.now(),
    newId: () => `00000000-0000-4000-8000-${String(++ids).padStart(12, '0')}`,
    isPeer: () => peer,
  };
}

function webRequest(method: 'GET' | 'POST', path: string, headers: Record<string, string>, body?: unknown) {
  const init: RequestInit = { method, headers: { ...(method === 'POST' ? { 'content-type': 'application/json' } : {}), ...headers } };
  if (method === 'POST') init.body = typeof body === 'string' ? body : JSON.stringify(body ?? {});
  return HttpServerRequest.fromWeb(new Request(`http://localhost${path}`, init));
}

async function request(method: 'GET' | 'POST', path: string, headers: Record<string, string>, body?: unknown) {
  const req = webRequest(method, path, headers, body);
  const response = await Effect.runPromise(
    Effect.scoped(Effect.flatMap(HttpRouter.toHttpEffect(teamSocialRouteLayer), (app) => Effect.provideService(app, HttpServerRequest.HttpServerRequest, req))) as Effect.Effect<HttpServerResponse.HttpServerResponse>,
  );
  const text = await HttpServerResponse.toWeb(response).text();
  return { status: response.status, headers: response.headers, json: text ? (JSON.parse(text) as Record<string, unknown>) : null };
}

async function memberBearer(userId: string, orgId = ORG): Promise<Record<string, string>> {
  const login = LOGINS[userId]!;
  const { token, record } = await createAccessToken({ name: `Teammate ${login}`, kind: 'member', scopes: [], memberUserId: userId, memberLogin: login, orgId });
  memberRecords.push({ id: record.id, memberUserId: userId, orgId });
  return { authorization: `Bearer ${token}` };
}

const OPERATOR = { [INTERNAL_TOKEN_HEADER]: INTERNAL_TOKEN };
const NOTES = '/api/team/projects/alpha/issues/ALP-1/notes';
const SUBSCRIPTION = '/api/team/projects/alpha/issues/ALP-1/subscription';
const PRESENCE = '/api/team/projects/alpha/presence';
const INBOX = '/api/team/inbox';

beforeEach(async () => {
  home = await mkdtemp(join(tmpdir(), 'pan-6521-team-social-route-'));
  process.env.OVERDECK_HOME = home;
  process.env.OVERDECK_INTERNAL_TOKEN = INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  _resetAccessTokensForTests();
  peer = false;
  fresh = true;
  audit = [];
  notes = [];
  social = { v: 1, principals: {} };
  socialWrites = 0;
  presence = createTeamPresence();
  memberRecords = [];
  ids = 0;
  _setTeamMemberRouteDepsForTests({ accessDeps, membership: () => socialDeps().membership(), appendTeamAudit: async (entry) => { audit.push(entry); } });
  _setTeamSocialRouteDepsForTests({ socialDeps });
});

afterEach(async () => {
  _setTeamMemberRouteDepsForTests();
  _setTeamSocialRouteDepsForTests();
  await _settleAccessTokenWritesForTests();
  _resetAccessTokensForTests();
  delete process.env.OVERDECK_INTERNAL_TOKEN;
  _resetInternalTokenCacheForTests();
  _resetDashboardSessionTokenForTests();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

describe('team-social routes (PAN-6521)', () => {
  // AC social-routes.ac1
  it('lets a member through on all seven routes and still refuses an agent route at the gate', async () => {
    const editor = await memberBearer(EDITOR);
    const responses = [
      await request('GET', INBOX, editor),
      await request('POST', '/api/team/inbox/read', editor, { all: true }),
      await request('POST', '/api/team/preferences', editor, { presenceOptIn: true }),
      await request('GET', NOTES, editor),
      await request('POST', NOTES, editor, { clientNoteId: CLIENT_ID, body: '@octo-host please check the rollback' }),
      await request('POST', SUBSCRIPTION, editor, { follow: true }),
      await request('POST', PRESENCE, editor, { state: 'here', issueId: 'ALP-1' }),
    ];
    expect(responses.map((res) => res.status)).toEqual([200, 200, 200, 200, 201, 200, 200]);
    for (const res of responses) expect(res.headers['cache-control']).toBe('no-store');
    expect(responses[4]!.json).toMatchObject({ duplicate: false, notified: 1, note: { body: '@octo-host please check the rollback', author: { kind: 'member', userId: EDITOR, login: 'mate' } } });
    expect(audit.map((line) => [line.action, line.outcome])).toEqual([['team.note', 'pending'], ['team.note', 'allowed']]);

    const refused = rejectUnauthorizedDashboardRequest(webRequest('GET', '/api/agents/x/pending-questions', editor));
    expect(refused?.status).toBe(403);
    // /team always sends the project query: the fence must judge the path without it.
    expect(rejectUnauthorizedDashboardRequest(webRequest('GET', `${INBOX}?project=alpha`, editor))).toBeNull();
    const filtered = await request('GET', `${INBOX}?project=alpha`, editor);
    expect(filtered.status).toBe(200);
    expect(filtered.json).toMatchObject({ principal: { kind: 'member', userId: EDITOR, login: 'mate' } });

    const inbox = await request('GET', `${INBOX}?project=alpha`, OPERATOR);
    expect(inbox.json).toMatchObject({ unread: 1, notifications: [{ hidden: false, projectKey: 'alpha', issueId: 'ALP-1', reason: 'mention', preview: '@octo-host please check the rollback' }] });
  });

  // AC social-routes.ac1
  it("refuses a viewer's note with one denied line, accepts its follow, and keeps other orgs' members out", async () => {
    const viewer = await memberBearer(VIEWER);
    const refused = await request('POST', NOTES, viewer, { clientNoteId: CLIENT_ID, body: 'hello' });
    expect(refused.status).toBe(403);
    expect(refused.json).toEqual({ error: 'team-forbidden', reason: 'role-too-low' });
    await vi.waitFor(() => expect(audit).toHaveLength(1));
    expect(audit[0]).toMatchObject({ outcome: 'denied', reason: 'role-too-low', issueId: 'ALP-1' });
    expect(notes).toEqual([]);

    const follow = await request('POST', SUBSCRIPTION, viewer, { follow: true });
    expect(follow.status).toBe(200);
    expect(follow.json).toEqual({ subscription: { following: true, pinned: false, snoozedUntil: null } });
    expect((await request('GET', NOTES, viewer)).json).toMatchObject({ canPost: false });

    const outsider = await memberBearer(OUTSIDER, OTHER_ORG);
    const isolated = await request('GET', NOTES, outsider);
    expect(isolated.status).toBe(403);
    expect(isolated.json).toEqual({ error: 'team-forbidden', reason: 'not-shared' });
  });

  // AC social-routes.ac2
  it('answers 400 to malformed bodies and writes nothing', async () => {
    const editor = await memberBearer(EDITOR);
    const day = 24 * 3_600_000;
    const bad = [
      await request('POST', NOTES, editor, { clientNoteId: CLIENT_ID, body: '   ' }),
      await request('POST', NOTES, editor, { clientNoteId: CLIENT_ID, body: 'x'.repeat(4001) }),
      await request('POST', NOTES, editor, { clientNoteId: 'not-a-uuid', body: 'hello' }),
      await request('POST', NOTES, editor, 'not json'),
      await request('POST', SUBSCRIPTION, editor, { snoozeUntil: new Date(Date.now() - 1_000).toISOString() }),
      await request('POST', SUBSCRIPTION, editor, { snoozeUntil: new Date(Date.now() + 8 * day).toISOString() }),
      await request('POST', SUBSCRIPTION, editor, {}),
      await request('POST', SUBSCRIPTION, editor, { follow: 'yes' }),
      await request('POST', '/api/team/inbox/read', editor, { ids: [] }),
      await request('POST', '/api/team/preferences', editor, { presenceOptIn: 'on' }),
      await request('POST', PRESENCE, editor, { state: 'away', issueId: null }),
    ];
    for (const res of bad) {
      expect(res.status).toBe(400);
      expect(res.headers['cache-control']).toBe('no-store');
    }
    expect(notes).toEqual([]);
    expect(socialWrites).toBe(0);
    expect(audit).toEqual([]);
    // A snooze 7 days ahead is accepted.
    expect((await request('POST', SUBSCRIPTION, editor, { snoozeUntil: new Date(Date.now() + 7 * day).toISOString() })).status).toBe(200);
  });

  // AC social-routes.ac2
  it('answers 503 team-unavailable to a member whose org snapshot is stale', async () => {
    const editor = await memberBearer(EDITOR);
    fresh = false;
    const res = await request('GET', INBOX, editor);
    expect(res.status).toBe(503);
    expect(res.json).toEqual({ error: 'team-unavailable' });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  // AC social-routes.ac2
  it('answers 503 team-primary-only on every route in a peer process', async () => {
    peer = true;
    const editor = await memberBearer(EDITOR);
    for (const res of [
      await request('GET', INBOX, editor),
      await request('POST', '/api/team/inbox/read', editor, { all: true }),
      await request('POST', '/api/team/preferences', editor, { presenceOptIn: true }),
      await request('GET', NOTES, editor),
      await request('POST', NOTES, editor, { clientNoteId: CLIENT_ID, body: 'hello' }),
      await request('POST', SUBSCRIPTION, OPERATOR, { follow: true }),
      await request('POST', PRESENCE, OPERATOR, { state: 'here', issueId: null }),
    ]) {
      expect(res.status).toBe(503);
      expect(res.json).toMatchObject({ code: 'team-primary-only' });
    }
    expect(notes).toEqual([]);
    expect(socialWrites).toBe(0);
    expect(audit).toEqual([]);
  });

  // AC social-routes.ac3
  it("refuses the operator's presence on another project's issue and notes on an unlinked project", async () => {
    const presenceReply = await request('POST', PRESENCE, OPERATOR, { state: 'here', issueId: 'BET-1' });
    expect(presenceReply.status).toBe(404);
    expect(presenceReply.json).toEqual({ error: 'This issue is not in this project.', code: 'issue-not-in-project' });
    const unlinked = await request('POST', '/api/team/projects/gamma/issues/GAM-1/notes', OPERATOR, { clientNoteId: CLIENT_ID, body: 'hello' });
    expect(unlinked.status).toBe(404);
    expect(unlinked.json).toEqual({ error: 'project-not-shared' });
    expect(notes).toEqual([]);
    expect(audit).toEqual([]);
  });
});
