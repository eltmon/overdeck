/**
 * PAN-6521 factory-social: notes, mentions, the one-notification-per-recipient fan-out, follows, pins, snoozes, the
 * re-authorized inbox and opt-in presence. Every door is injected: the membership snapshot, member records, team
 * links, an in-memory note store and social file, an audit collector and a real in-memory presence registry. Fake
 * timers drive snooze expiry; `deps.now` reads `Date.now`. No real file, network or agent.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('../../routes/agents/messaging.js', () => ({
  handleAgentMessage: vi.fn(),
  validateAgentMessageOrigin: vi.fn(),
  postAgentMessageRoute: {},
  postAgentTellRoute: {},
  postAgentPokeRoute: {},
}));
vi.mock('../../routes/agents/spawn-issue.js', () => ({
  emitDirtyWorkspaceRefusalActivity: vi.fn(),
  isOnlyOverdeckRuntimeWorkspaceChanges: vi.fn(),
  spawnGuardrailResourcesHint: vi.fn(),
  resolveSpawnGuardrailRefusal: vi.fn(),
  spawnAfterClearingStartGates: vi.fn(),
  spawnIssueAgentForRoute: vi.fn(),
}));

import * as messaging from '../../routes/agents/messaging.js';
import * as spawnIssue from '../../routes/agents/spawn-issue.js';
import type { TeamAuditEntry } from '../../../../lib/teams/team-audit.js';
import type { TeamNote, TeamSocialFile } from '../../../../lib/teams/team-social.js';
import type { AccessRole, Principal } from '../../team-access.js';
import type { TeamMembership } from '../team-membership.js';
import { createTeamPresence, type TeamPresence } from '../team-presence.js';
import {
  INBOX_LIMIT,
  markNotificationsRead,
  postNote,
  projectActivity,
  publishPresence,
  readInbox,
  setPresenceOptIn,
  updateSubscription,
  type FactorySocialDeps,
} from '../factory-social.js';

const ORG = '11111111-1111-4111-8111-111111111111';
const USER_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const USER_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const LOGINS: Record<string, string> = { [USER_A]: 'octo-a', [USER_B]: 'octo-b' };
const KEY_A = `member:${USER_A}` as const;
const KEY_B = `member:${USER_B}` as const;

function member(userId: string): Principal {
  return { kind: 'member', tokenId: `tok-${LOGINS[userId]}`, userId, orgId: ORG, login: LOGINS[userId]! };
}
const A = member(USER_A);
const B = member(USER_B);
const OPERATOR: Principal = { kind: 'operator' };

interface World {
  fresh: boolean;
  roles: Map<string, AccessRole | null>;
  links: Record<string, { orgId: string; projectId: string; linkedAt: string }>;
  records: Array<{ id: string; memberUserId: string; orgId: string }>;
  notes: TeamNote[];
  social: TeamSocialFile;
  socialWrites: number;
  audit: TeamAuditEntry[];
  presence: TeamPresence;
  ids: number;
  peer: boolean;
  failAudit: boolean;
  failNotes: boolean;
  failSocialWrites: number;
}

let world: World;

function freshWorld(): World {
  return {
    fresh: true,
    roles: new Map<string, AccessRole | null>([[USER_A, 'editor'], [USER_B, 'editor']]),
    links: { alpha: { orgId: ORG, projectId: 'p-alpha', linkedAt: '2026-12-01T00:00:00.000Z' }, beta: { orgId: ORG, projectId: 'p-beta', linkedAt: '2026-12-01T00:00:00.000Z' } },
    records: [USER_A, USER_B].map((userId) => ({ id: `rec-${LOGINS[userId]}`, memberUserId: userId, orgId: ORG })),
    notes: [],
    social: { v: 1, principals: {} },
    socialWrites: 0,
    audit: [],
    presence: createTeamPresence(),
    ids: 0,
    peer: false,
    failAudit: false,
    failNotes: false,
    failSocialWrites: 0,
  };
}

function issueProject(issueId: string): string | null {
  if (/^PAN-/i.test(issueId)) return 'alpha';
  if (/^BETA-/i.test(issueId)) return 'beta';
  if (/^GAMMA-/i.test(issueId)) return 'gamma';
  return null;
}

function deps(): FactorySocialDeps {
  const w = world;
  const membership = {
    effectiveRole: (orgId: string, userId: string, projectKey: string) => {
      if (!w.fresh) return { fresh: false as const };
      const linked = w.links[projectKey]?.orgId === orgId;
      return { fresh: true as const, linked, role: linked ? w.roles.get(userId) ?? null : null };
    },
    isFresh: () => w.fresh,
    loginOf: (_orgId: string, userId: string) => LOGINS[userId] ?? null,
    refreshNow: async () => undefined,
    invalidate: () => undefined,
    stop: () => undefined,
  } satisfies TeamMembership;
  return {
    membership: () => membership,
    liveMemberRecords: () => w.records,
    readTeamLinks: async () => ({ ...w.links }),
    hostLogin: async () => 'octo-host',
    issueProject,
    issueTitle: (issueId) => (issueId.toUpperCase() === 'PAN-1' ? 'Migrate the schema' : null),
    readTaskNotes: async (projectKey, issueId) => w.notes.filter((note) => note.projectKey === projectKey && note.issueId === issueId.toUpperCase()).map((note) => structuredClone(note)),
    findTeamNote: async (noteId) => structuredClone(w.notes.find((note) => note.id === noteId) ?? null),
    appendTeamNote: async (note) => {
      if (w.failNotes) throw new Error('EIO');
      const existing = w.notes.find((stored) => stored.author === note.author && stored.clientNoteId === note.clientNoteId);
      if (existing) return { note: structuredClone(existing), duplicate: true };
      const stored: TeamNote = { v: 1, ...structuredClone(note) };
      w.notes.push(stored);
      return { note: structuredClone(stored), duplicate: false };
    },
    readTeamSocial: async () => structuredClone(w.social),
    updateTeamSocial: async (decide) => {
      const { next, result } = decide(structuredClone(w.social));
      if (next !== null) {
        if (w.failSocialWrites > 0) {
          w.failSocialWrites -= 1;
          throw new Error('Cannot write team-social.json');
        }
        w.social = structuredClone(next);
        w.socialWrites += 1;
      }
      return result;
    },
    appendTeamAudit: async (entry) => {
      if (w.failAudit) throw new Error('EIO');
      w.audit.push(structuredClone(entry));
    },
    presence: () => w.presence,
    now: () => Date.now(),
    newId: () => `00000000-0000-4000-8000-${String(++w.ids).padStart(12, '0')}`,
    isPeer: () => w.peer,
  };
}

let clientIds = 0;
function post(actor: Principal, issueId: string, body: string, clientNoteId = `client-${++clientIds}`) {
  return postNote(actor, { projectKey: issueProject(issueId)!, issueId }, { clientNoteId, body, method: 'POST', requestPath: `/api/team/projects/x/issues/${issueId}/notes` }, deps());
}

function notificationsOf(key: string) {
  return world.social.principals[key]?.notifications ?? [];
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-14T12:00:00.000Z'));
  world = freshWorld();
  clientIds = 0;
});

afterEach(() => {
  vi.useRealTimers();
});

describe('social applies the configured behavior', () => {
  // AC social-service.ac1
  it('resolves mentions once per principal and sends one notification per recipient', async () => {
    expect((await updateSubscription(B, { projectKey: 'alpha', issueId: 'PAN-1' }, { follow: true }, deps())).status).toBe(200);
    const reply = await post(A, 'pan-1', '@octo-b and @OCTO-B and @octo-host');
    expect(reply.status).toBe(201);
    expect(world.notes).toHaveLength(1);
    expect(world.notes[0]!.mentions).toEqual([KEY_B, 'operator']);
    expect(world.notes[0]!.issueId).toBe('PAN-1');
    expect(reply.body).toMatchObject({ notified: 2, duplicate: false, note: { mentions: [{ key: KEY_B, login: 'octo-b' }, { key: 'operator', login: 'octo-host' }] } });
    expect(notificationsOf(KEY_B)).toEqual([expect.objectContaining({ reason: 'mention', projectKey: 'alpha', issueId: 'PAN-1', readAt: null })]);
    expect(notificationsOf('operator')).toEqual([expect.objectContaining({ reason: 'mention' })]);
    expect(notificationsOf(KEY_A)).toEqual([]);

    // A later note B follows but does not mention notifies B with reason follow.
    await post(A, 'PAN-1', 'no mention here, @nobody');
    expect(notificationsOf(KEY_B).map((entry) => entry.reason)).toEqual(['mention', 'follow']);
    expect(world.notes[1]!.mentions).toEqual([]);
  });

  // AC social-service.ac1
  it('keeps a pin for a later inbox read and refuses a 21st pin with pin-limit', async () => {
    expect((await updateSubscription(B, { projectKey: 'alpha', issueId: 'PAN-1' }, { pin: true }, deps())).body).toEqual({ subscription: { following: false, pinned: true, snoozedUntil: null } });
    const inbox = await readInbox(B, { projectKey: null }, deps());
    expect(inbox.body.pinned).toEqual([{ projectKey: 'alpha', issueId: 'PAN-1', title: 'Migrate the schema', pinnedAt: '2026-12-14T12:00:00.000Z' }]);
    for (let n = 2; n <= 20; n += 1) expect((await updateSubscription(B, { projectKey: 'alpha', issueId: `PAN-${n}` }, { pin: true }, deps())).status).toBe(200);
    const refused = await updateSubscription(B, { projectKey: 'alpha', issueId: 'PAN-21' }, { pin: true }, deps());
    expect(refused).toEqual({ status: 409, body: { error: 'You can pin up to 20 tasks. Unpin one first.', code: 'pin-limit' } });
    // Pinning a task that is already pinned is a no-op 200, not a limit refusal.
    const writes = world.socialWrites;
    expect((await updateSubscription(B, { projectKey: 'alpha', issueId: 'PAN-1' }, { pin: true }, deps())).status).toBe(200);
    expect(world.socialWrites).toBe(writes);
  });

  // AC social-service.ac2
  it('hides a snoozed task until the snooze ends', async () => {
    await post(A, 'PAN-1', '@octo-b please look');
    const until = new Date(Date.now() + 3_600_000).toISOString();
    expect((await updateSubscription(B, { projectKey: 'alpha', issueId: 'PAN-1' }, { snoozeUntil: until }, deps())).body).toEqual({
      subscription: { following: false, pinned: false, snoozedUntil: until },
    });
    const snoozed = await readInbox(B, { projectKey: null }, deps());
    expect(snoozed.body).toMatchObject({ unread: 0, notifications: [], snoozed: [{ projectKey: 'alpha', issueId: 'PAN-1', until }] });

    vi.advanceTimersByTime(3_600_001);
    const after = await readInbox(B, { projectKey: null }, deps());
    expect(after.body).toMatchObject({ unread: 1, snoozed: [] });
    expect(after.body.notifications).toHaveLength(1);
  });

  // AC social-service.ac2
  it('never publishes or shows peers to a principal that has not opted in', async () => {
    await setPresenceOptIn(A, true, deps());
    await publishPresence(A, 'alpha', { state: 'here', issueId: 'PAN-1' }, deps());
    expect(await publishPresence(B, 'alpha', { state: 'here', issueId: 'PAN-1' }, deps())).toEqual({ status: 200, body: { published: false, reason: 'opted-out', peers: [] } });
    expect((await publishPresence(A, 'alpha', { state: 'here', issueId: null }, deps())).body).toMatchObject({ published: true, peers: [] });

    // B opts in, is seen, then opts out and disappears at once.
    await setPresenceOptIn(B, true, deps());
    await publishPresence(B, 'alpha', { state: 'here', issueId: 'PAN-1' }, deps());
    expect((await publishPresence(A, 'alpha', { state: 'here', issueId: null }, deps())).body.peers).toEqual([
      { principal: { kind: 'member', userId: USER_B, login: 'octo-b' }, issueIds: ['PAN-1'], lastSeenAt: '2026-12-14T12:00:00.000Z' },
    ]);
    await setPresenceOptIn(B, false, deps());
    expect((await publishPresence(A, 'alpha', { state: 'here', issueId: null }, deps())).body.peers).toEqual([]);
    // A viewer without opt-in sees no viewers on the task either.
    expect((await projectActivity(B, { projectKey: 'alpha', issueId: 'PAN-1' }, deps())).body).toMatchObject({ viewers: [], presenceOptIn: false });
  });

  // AC social-service.ac3
  it('drops a revoked teammate from presence, fan-out and previews', async () => {
    await setPresenceOptIn(A, true, deps());
    await setPresenceOptIn(B, true, deps());
    await publishPresence(B, 'alpha', { state: 'here', issueId: 'PAN-1' }, deps());
    expect((await publishPresence(A, 'alpha', { state: 'here', issueId: 'PAN-1' }, deps())).body.peers).toHaveLength(1);
    expect((await projectActivity(A, { projectKey: 'alpha', issueId: 'PAN-1' }, deps())).body.viewers).toEqual([
      { principal: { kind: 'member', userId: USER_B, login: 'octo-b' }, lastSeenAt: '2026-12-14T12:00:00.000Z' },
    ]);
    await updateSubscription(B, { projectKey: 'alpha', issueId: 'PAN-1' }, { follow: true, pin: true }, deps());
    await post(A, 'PAN-1', '@octo-b first');
    expect(notificationsOf(KEY_B)).toHaveLength(1);

    world.records = world.records.filter((record) => record.memberUserId !== USER_B);
    expect((await publishPresence(A, 'alpha', { state: 'here', issueId: 'PAN-1' }, deps())).body.peers).toEqual([]);
    const second = await post(A, 'PAN-1', '@octo-b second');
    expect(second.body.notified).toBe(0);
    expect(world.notes[1]!.mentions).toEqual([]);
    expect(notificationsOf(KEY_B)).toHaveLength(1);
    expect(world.social.principals[KEY_B]!.follows).toEqual({});
    expect(world.social.principals[KEY_B]!.pins).toEqual({});
    const inbox = await readInbox(B, { projectKey: null }, deps());
    expect(inbox.body.notifications).toEqual([{ id: notificationsOf(KEY_B)[0]!.id, reason: 'mention', createdAt: '2026-12-14T12:00:00.000Z', readAt: null, hidden: true }]);
  });

  // AC social-service.ac3
  it('keeps projects apart', async () => {
    await post(A, 'PAN-1', '@octo-host alpha note');
    expect((await projectActivity(OPERATOR, { projectKey: 'beta', issueId: 'BETA-1' }, deps())).body.notes).toEqual([]);
    expect((await projectActivity(OPERATOR, { projectKey: 'alpha', issueId: 'PAN-1' }, deps())).body.notes).toHaveLength(1);
    expect((await readInbox(OPERATOR, { projectKey: 'beta' }, deps())).body).toMatchObject({ notifications: [], unread: 0 });
    expect((await readInbox(OPERATOR, { projectKey: 'alpha' }, deps())).body.notifications).toHaveLength(1);
  });

  // AC social-service.ac3
  it('stores command-shaped notes as text and never reaches an agent door', async () => {
    expect((await post(A, 'PAN-1', '/clear')).status).toBe(201);
    expect((await post(A, 'PAN-1', 'pan start PAN-1')).status).toBe(201);
    expect(world.notes.map((note) => note.body)).toEqual(['/clear', 'pan start PAN-1']);
    for (const door of [messaging.handleAgentMessage, messaging.validateAgentMessageOrigin, spawnIssue.spawnIssueAgentForRoute, spawnIssue.spawnAfterClearingStartGates]) {
      expect(vi.mocked(door)).not.toHaveBeenCalled();
    }
  });

  // AC social-service.ac4
  it('hides rows a teammate can no longer read, and gives the operator full rows with a bounded preview', async () => {
    await updateSubscription(B, { projectKey: 'alpha', issueId: 'PAN-1' }, { pin: true }, deps());
    await updateSubscription(B, { projectKey: 'alpha', issueId: 'PAN-2' }, { snoozeUntil: new Date(Date.now() + 60_000).toISOString() }, deps());
    const long = `@octo-b @octo-host ${'word   '.repeat(60)}`;
    await post(A, 'PAN-1', long);
    vi.advanceTimersByTime(1_000);
    await post(A, 'BETA-1', '@octo-host on beta');

    world.roles.set(USER_B, null);
    const hidden = await readInbox(B, { projectKey: null }, deps());
    expect(hidden.body.notifications).toHaveLength(1);
    expect(Object.keys((hidden.body.notifications as object[])[0]!).sort()).toEqual(['createdAt', 'hidden', 'id', 'readAt', 'reason']);
    expect(hidden.body).toMatchObject({ pinned: [], snoozed: [] });

    const full = await readInbox(OPERATOR, { projectKey: null }, deps());
    const rows = full.body.notifications as Array<Record<string, unknown>>;
    expect(rows.map((row) => row.issueId)).toEqual(['BETA-1', 'PAN-1']);
    expect(rows[1]).toMatchObject({ hidden: false, projectKey: 'alpha', title: 'Migrate the schema', author: { kind: 'member', userId: USER_A, login: 'octo-a' } });
    const preview = rows[1]!.preview as string;
    expect(preview).toHaveLength(161);
    expect(preview.endsWith('…')).toBe(true);
    expect(preview).not.toMatch(/\s{2}/);
    expect(rows[0]!.preview).toBe('@octo-host on beta');

    // The answer counts unread rows within the same project filter, as the project-filtered inbox shows it.
    expect((await markNotificationsRead(OPERATOR, { all: true, projectKey: 'alpha' }, deps())).body).toEqual({ unread: 0 });
    expect((await readInbox(OPERATOR, { projectKey: null }, deps())).body.unread).toBe(1);
    const marked = notificationsOf('operator');
    expect(marked.find((entry) => entry.projectKey === 'alpha')!.readAt).toBe('2026-12-14T12:00:01.000Z');
    expect(marked.find((entry) => entry.projectKey === 'beta')!.readAt).toBeNull();
    expect((await markNotificationsRead(OPERATOR, { ids: [marked.find((entry) => entry.projectKey === 'beta')!.id] }, deps())).body).toEqual({ unread: 0 });
  });

  it('lists the newest notifications first, at most INBOX_LIMIT, and counts every unread one', async () => {
    for (let n = 0; n < INBOX_LIMIT + 5; n += 1) {
      await post(A, 'PAN-1', `@octo-host note ${n}`);
      vi.advanceTimersByTime(1);
    }
    const inbox = await readInbox(OPERATOR, { projectKey: 'alpha' }, deps());
    const rows = inbox.body.notifications as Array<{ preview: string }>;
    expect(rows).toHaveLength(INBOX_LIMIT);
    expect(rows[0]!.preview).toBe(`@octo-host note ${INBOX_LIMIT + 4}`);
    expect(inbox.body.unread).toBe(INBOX_LIMIT + 5);
  });

  it('answers 200 with empty lists for a principal with no stored state', async () => {
    expect(await readInbox(OPERATOR, { projectKey: null }, deps())).toEqual({
      status: 200,
      body: { principal: { kind: 'operator', login: 'octo-host' }, presenceOptIn: false, unread: 0, notifications: [], pinned: [], snoozed: [] },
    });
  });

  it('lets a viewer read notes and subscribe but reports canPost false', async () => {
    world.roles.set(USER_B, 'viewer');
    await post(A, 'PAN-1', 'hello');
    const activity = await projectActivity(B, { projectKey: 'alpha', issueId: 'pan-1' }, deps());
    expect(activity.body).toMatchObject({ issueId: 'PAN-1', title: 'Migrate the schema', canPost: false, principal: { kind: 'member', userId: USER_B, login: 'octo-b' } });
    expect((activity.body.notes as Array<{ body: string }>).map((note) => note.body)).toEqual(['hello']);
    expect((await projectActivity(A, { projectKey: 'alpha', issueId: 'PAN-1' }, deps())).body.canPost).toBe(true);
  });
});

describe('social preserves state on refusal or retry', () => {
  // AC social-service.ac5
  it('a retried post returns the first note and adds no second note or notification', async () => {
    const first = await post(A, 'PAN-1', '@octo-b @octo-host look', 'client-retry');
    const auditBefore = world.audit.length;
    const second = await post(A, 'PAN-1', 'a different body', 'client-retry');
    expect(second.status).toBe(200);
    expect(second.body).toMatchObject({ duplicate: true, notified: 0, note: { id: (first.body.note as { id: string }).id, body: '@octo-b @octo-host look' } });
    expect(world.notes).toHaveLength(1);
    expect(notificationsOf(KEY_B)).toHaveLength(1);
    expect(notificationsOf('operator')).toHaveLength(1);
    const added = world.audit.slice(auditBefore);
    expect(added.map((line) => [line.action, line.outcome, line.reason])).toEqual([
      ['team.note', 'pending', undefined],
      ['team.note', 'allowed', 'duplicate'],
    ]);
    expect(added[1]).toMatchObject({ status: 200, noteId: world.notes[0]!.id, requestId: added[0]!.requestId, tokenId: 'tok-octo-a' });
    expect(JSON.stringify(world.audit)).not.toContain('look');
  });

  // AC social-service.ac5
  it('a failed intent audit line stores nothing', async () => {
    world.failAudit = true;
    expect(await post(A, 'PAN-1', '@octo-b hi')).toEqual({ status: 503, body: { error: 'The team audit log cannot be written.', code: 'audit-unavailable' } });
    expect(world.notes).toEqual([]);
    expect(world.socialWrites).toBe(0);
  });

  // AC social-service.ac5
  it('a failed fan-out answers social-unavailable with the note id, and a retry completes the notifications', async () => {
    world.failSocialWrites = 1;
    const failed = await post(A, 'PAN-1', '@octo-b @octo-host look', 'client-1');
    expect(failed.status).toBe(503);
    expect(failed.body).toMatchObject({ code: 'social-unavailable', noteId: world.notes[0]!.id });
    expect(world.notes).toHaveLength(1);
    expect(notificationsOf(KEY_B)).toEqual([]);
    expect(world.audit.at(-1)).toMatchObject({ outcome: 'failed', status: 503, reason: 'social-unavailable', noteId: world.notes[0]!.id });

    const retry = await post(A, 'PAN-1', '@octo-b @octo-host look', 'client-1');
    expect(retry.body).toMatchObject({ duplicate: true, notified: 2 });
    expect(notificationsOf(KEY_B)).toHaveLength(1);
    expect(notificationsOf('operator')).toHaveLength(1);
    expect((await post(A, 'PAN-1', '@octo-b @octo-host look', 'client-1')).body).toMatchObject({ notified: 0 });
    expect(notificationsOf(KEY_B)).toHaveLength(1);
  });

  it('a clientNoteId reused on another task answers 409 and fans out nothing', async () => {
    await post(A, 'PAN-1', '@octo-b first', 'client-shared');
    const writes = world.socialWrites;
    const reply = await post(A, 'PAN-2', '@octo-b second', 'client-shared');
    expect(reply).toEqual({ status: 409, body: { error: 'This note id was already used on another task. Write the note again.', code: 'client-note-id-reused' } });
    expect(world.notes).toHaveLength(1);
    expect(world.socialWrites).toBe(writes);
    expect(world.audit.at(-1)).toMatchObject({ outcome: 'denied', status: 409, reason: 'client-note-id-reused', issueId: 'PAN-2' });
  });

  it('a failed note append answers social-unavailable and fans out nothing', async () => {
    world.failNotes = true;
    const reply = await post(A, 'PAN-1', '@octo-b hi');
    expect(reply.body).toMatchObject({ code: 'social-unavailable' });
    expect(world.socialWrites).toBe(0);
    expect(world.audit.map((line) => line.outcome)).toEqual(['pending', 'failed']);
  });

  // AC social-service.ac5
  it('an unshared project answers the operator 404 project-not-shared and writes nothing', async () => {
    expect(await postNote(OPERATOR, { projectKey: 'gamma', issueId: 'GAMMA-1' }, { clientNoteId: 'c', body: 'hi', method: 'POST', requestPath: '/x' }, deps())).toEqual({
      status: 404,
      body: { error: 'project-not-shared' },
    });
    expect(await projectActivity(OPERATOR, { projectKey: 'gamma', issueId: 'GAMMA-1' }, deps())).toEqual({ status: 404, body: { error: 'project-not-shared' } });
    expect((await postNote(B, { projectKey: 'gamma', issueId: 'GAMMA-1' }, { clientNoteId: 'c', body: 'hi', method: 'POST', requestPath: '/x' }, deps())).status).toBe(403);
    expect(world.audit).toEqual([]);
    expect(world.notes).toEqual([]);
    expect(world.socialWrites).toBe(0);
  });

  it('an issue of another project answers 404 issue-not-in-project and writes nothing', async () => {
    const reply = await postNote(OPERATOR, { projectKey: 'alpha', issueId: 'BETA-1' }, { clientNoteId: 'c', body: 'hi', method: 'POST', requestPath: '/x' }, deps());
    expect(reply).toEqual({ status: 404, body: { error: 'This issue is not in this project.', code: 'issue-not-in-project' } });
    expect((await publishPresence(OPERATOR, 'alpha', { state: 'here', issueId: 'BETA-1' }, deps())).status).toBe(404);
    expect(world.audit).toEqual([]);
    expect(world.notes).toEqual([]);
  });

  // AC social-service.ac5
  it('a peer dashboard answers every function with team-primary-only and writes nothing', async () => {
    world.peer = true;
    const task = { projectKey: 'alpha', issueId: 'PAN-1' };
    const replies = await Promise.all([
      postNote(A, task, { clientNoteId: 'c', body: 'hi', method: 'POST', requestPath: '/x' }, deps()),
      updateSubscription(A, task, { follow: true }, deps()),
      markNotificationsRead(A, { all: true, projectKey: null }, deps()),
      setPresenceOptIn(A, true, deps()),
      publishPresence(A, 'alpha', { state: 'here', issueId: null }, deps()),
      readInbox(A, { projectKey: null }, deps()),
      projectActivity(A, task, deps()),
    ]);
    for (const reply of replies) expect(reply).toEqual({ status: 503, body: { error: 'Team notes live on the primary dashboard. Open them there.', code: 'team-primary-only' } });
    expect(world.audit).toEqual([]);
    expect(world.notes).toEqual([]);
    expect(world.socialWrites).toBe(0);
    expect(world.presence.peers('alpha', Date.now())).toEqual([]);
  });

  it('a corrupt social file answers social-unavailable naming the path', async () => {
    const failing = { ...deps(), readTeamSocial: async () => Promise.reject(new Error('Cannot read /home/x/team-social.json: unexpected shape')) };
    const reply = await readInbox(OPERATOR, { projectKey: null }, failing);
    expect(reply.status).toBe(503);
    expect(reply.body.code).toBe('social-unavailable');
    expect(reply.body.error).toMatch(/team-social\.json/);
  });

  it('rejects a snooze in the past or more than 7 days ahead, and an empty subscription body', async () => {
    const task = { projectKey: 'alpha', issueId: 'PAN-1' };
    expect((await updateSubscription(A, task, { snoozeUntil: new Date(Date.now() - 1).toISOString() }, deps())).status).toBe(400);
    expect((await updateSubscription(A, task, { snoozeUntil: new Date(Date.now() + 8 * 24 * 3_600_000).toISOString() }, deps())).status).toBe(400);
    expect((await updateSubscription(A, task, {}, deps())).status).toBe(400);
    expect(world.socialWrites).toBe(0);
  });
});
