/**
 * PAN-630 membership-sync: the team membership snapshot service with every door
 * stubbed and fake timers (refresh every 30 s, stale after 90 s).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { MemberAccess, OrgDetail, OrgMember, TeamsResult } from '../../../../lib/account/teams-client.js';
import type { TeamAuditEntry } from '../../../../lib/teams/team-audit.js';
import type { TeamLink } from '../../../../lib/teams/team-links.js';
import {
  createTeamMembership,
  type MemberRecordRef,
  TEAM_MEMBERSHIP_MAX_AGE_MS,
  TEAM_MEMBERSHIP_REFRESH_MS,
  type TeamMembershipDeps,
} from '../team-membership.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const USER = '11111111-1111-4111-8111-111111111111';
const OTHER_USER = '22222222-2222-4222-8222-222222222222';
const PROJECT_ALPHA = 'p-alpha';

function member(userId: string, access: MemberAccess[]): OrgMember {
  return { userId, githubLogin: `login-${userId.slice(0, 2)}`, orgRole: 'member', joinedAt: 0, access };
}

function orgDetail(orgId: string, members: OrgMember[]): TeamsResult<OrgDetail> {
  return { ok: true, value: { org: { orgId, name: 'Team', createdBy: USER, createdAt: 0 }, projects: [], members } };
}

interface Harness {
  deps: TeamMembershipDeps;
  records: MemberRecordRef[];
  links: Record<string, TeamLink>;
  orgAnswer: Map<string, TeamsResult<OrgDetail>>;
  getOrg: ReturnType<typeof vi.fn>;
  revoke: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  audit: TeamAuditEntry[];
}

function harness(records: MemberRecordRef[]): Harness {
  const h = {
    records,
    links: { alpha: { orgId: ORG_A, projectId: PROJECT_ALPHA, linkedAt: '2026-12-01T00:00:00Z' } } as Record<string, TeamLink>,
    orgAnswer: new Map<string, TeamsResult<OrgDetail>>(),
    audit: [] as TeamAuditEntry[],
  } as Harness;
  h.getOrg = vi.fn(async (_base: string, _token: string, orgId: string) => h.orgAnswer.get(orgId) ?? { ok: false, kind: 'unreachable', detail: 'no stub' });
  h.revoke = vi.fn(async (id: string) => {
    h.records = h.records.filter((record) => record.id !== id);
  });
  h.close = vi.fn(() => 1);
  h.deps = {
    listMemberRecords: () => h.records,
    readTeamLinks: async () => ({ ...h.links }),
    readAccount: async () => ({ baseUrl: 'https://overdeck.example', accessToken: `odd_${'a'.repeat(64)}` }),
    getOrg: h.getOrg as unknown as TeamMembershipDeps['getOrg'],
    revokeAccessToken: h.revoke as unknown as TeamMembershipDeps['revokeAccessToken'],
    closeDeviceConnections: h.close as unknown as TeamMembershipDeps['closeDeviceConnections'],
    appendTeamAudit: async (entry) => {
      h.audit.push(entry);
    },
    now: () => Date.now(),
  };
  return h;
}

const RECORD: MemberRecordRef = { id: 'tok-1', memberUserId: USER, memberLogin: 'octo', orgId: ORG_A };

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-14T00:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('team membership snapshot (PAN-630)', () => {
  // AC membership-sync.ac1
  it('resolves the higher of the instance and project rows once the start refresh lands', async () => {
    const h = harness([RECORD]);
    h.orgAnswer.set(ORG_A, orgDetail(ORG_A, [member(USER, [{ scope: 'instance', projectId: null, role: 'viewer' }, { scope: 'project', projectId: PROJECT_ALPHA, role: 'editor' }])]));
    const service = createTeamMembership(h.deps);
    expect(service.effectiveRole(ORG_A, USER, 'alpha')).toEqual({ fresh: false });
    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(service.effectiveRole(ORG_A, USER, 'alpha')).toEqual({ fresh: true, linked: true, role: 'editor' });
    expect(service.effectiveRole(ORG_A, USER, 'beta')).toEqual({ fresh: true, linked: false, role: null });
    expect(service.effectiveRole(ORG_A, OTHER_USER, 'alpha')).toEqual({ fresh: true, linked: true, role: null });
    expect(service.isFresh(ORG_A)).toBe(true);
    expect(service.loginOf(ORG_A, USER)).toBe('login-11');
    service.stop();
  });

  // AC membership-sync.ac1
  it('never calls getOrg when no member record exists', async () => {
    const h = harness([]);
    const service = createTeamMembership(h.deps);
    service.start();
    await vi.advanceTimersByTimeAsync(TEAM_MEMBERSHIP_REFRESH_MS * 4);
    expect(h.getOrg).not.toHaveBeenCalled();
    service.stop();
  });

  // AC membership-sync.ac2
  it('revokes a member who left the org at the next tick, once, with one system access.revoked line', async () => {
    const h = harness([RECORD]);
    h.orgAnswer.set(ORG_A, orgDetail(ORG_A, [member(USER, [{ scope: 'instance', projectId: null, role: 'editor' }])]));
    const service = createTeamMembership(h.deps);
    service.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(h.revoke).not.toHaveBeenCalled();

    h.orgAnswer.set(ORG_A, orgDetail(ORG_A, []));
    await vi.advanceTimersByTimeAsync(TEAM_MEMBERSHIP_REFRESH_MS);
    await vi.advanceTimersByTimeAsync(TEAM_MEMBERSHIP_REFRESH_MS);
    expect(h.revoke).toHaveBeenCalledTimes(1);
    expect(h.revoke).toHaveBeenCalledWith('tok-1');
    expect(h.audit.filter((line) => line.action === 'access.revoked')).toEqual([
      expect.objectContaining({ actor: { kind: 'system' }, tokenId: 'tok-1', outcome: 'allowed' }),
    ]);
    service.stop();
  });

  // AC membership-sync.ac3
  it('closes a member\'s connections once when its role drops, and keeps the record', async () => {
    const h = harness([RECORD]);
    h.orgAnswer.set(ORG_A, orgDetail(ORG_A, [member(USER, [{ scope: 'project', projectId: PROJECT_ALPHA, role: 'editor' }])]));
    const service = createTeamMembership(h.deps);
    service.start();
    await vi.advanceTimersByTimeAsync(0);

    h.orgAnswer.set(ORG_A, orgDetail(ORG_A, [member(USER, [{ scope: 'project', projectId: PROJECT_ALPHA, role: 'viewer' }])]));
    await vi.advanceTimersByTimeAsync(TEAM_MEMBERSHIP_REFRESH_MS);
    await vi.advanceTimersByTimeAsync(TEAM_MEMBERSHIP_REFRESH_MS);
    expect(h.close).toHaveBeenCalledTimes(1);
    expect(h.close).toHaveBeenCalledWith('tok-1');
    expect(h.revoke).not.toHaveBeenCalled();
    expect(service.effectiveRole(ORG_A, USER, 'alpha')).toEqual({ fresh: true, linked: true, role: 'viewer' });
    expect(h.audit.map((line) => line.action)).toEqual(['access.changed']);
    service.stop();
  });

  // AC membership-sync.ac3
  it('closes a member\'s connections once when its project is unlinked from the org', async () => {
    const h = harness([RECORD]);
    h.orgAnswer.set(ORG_A, orgDetail(ORG_A, [member(USER, [{ scope: 'instance', projectId: null, role: 'owner' }])]));
    const service = createTeamMembership(h.deps);
    service.start();
    await vi.advanceTimersByTimeAsync(0);

    h.links = {};
    await vi.advanceTimersByTimeAsync(TEAM_MEMBERSHIP_REFRESH_MS);
    await vi.advanceTimersByTimeAsync(TEAM_MEMBERSHIP_REFRESH_MS);
    expect(h.close).toHaveBeenCalledTimes(1);
    expect(h.revoke).not.toHaveBeenCalled();
    expect(service.effectiveRole(ORG_A, USER, 'alpha')).toEqual({ fresh: true, linked: false, role: null });
    service.stop();
  });

  // AC membership-sync.ac4
  it('keeps the old snapshot while unreachable, then reports stale after 90 s, revoking nothing', async () => {
    const h = harness([RECORD]);
    h.orgAnswer.set(ORG_A, orgDetail(ORG_A, [member(USER, [{ scope: 'instance', projectId: null, role: 'viewer' }])]));
    const service = createTeamMembership(h.deps);
    service.start();
    await vi.advanceTimersByTimeAsync(0);

    h.orgAnswer.set(ORG_A, { ok: false, kind: 'unreachable', detail: 'timeout' });
    await vi.advanceTimersByTimeAsync(TEAM_MEMBERSHIP_REFRESH_MS * 2);
    expect(service.effectiveRole(ORG_A, USER, 'alpha')).toEqual({ fresh: true, linked: true, role: 'viewer' });
    await vi.advanceTimersByTimeAsync(TEAM_MEMBERSHIP_MAX_AGE_MS - TEAM_MEMBERSHIP_REFRESH_MS * 2 + 1);
    expect(service.effectiveRole(ORG_A, USER, 'alpha')).toEqual({ fresh: false });
    expect(service.isFresh(ORG_A)).toBe(false);
    expect(h.revoke).not.toHaveBeenCalled();
    service.stop();
  });

  // AC membership-sync.ac4
  it('revokes every member record of an org the host can no longer read (org_not_found), and no other org\'s', async () => {
    const other: MemberRecordRef = { id: 'tok-2', memberUserId: OTHER_USER, memberLogin: 'hubot', orgId: ORG_A };
    const elsewhere: MemberRecordRef = { id: 'tok-3', memberUserId: USER, memberLogin: 'octo', orgId: ORG_B };
    const h = harness([RECORD, other, elsewhere]);
    h.orgAnswer.set(ORG_A, { ok: false, kind: 'refused', status: 404, error: 'org_not_found' });
    h.orgAnswer.set(ORG_B, orgDetail(ORG_B, [member(USER, [])]));
    const service = createTeamMembership(h.deps);
    await service.refreshNow();
    expect(h.revoke.mock.calls.map(([id]) => id).sort()).toEqual(['tok-1', 'tok-2']);
    expect(service.isFresh(ORG_A)).toBe(false);
    expect(service.isFresh(ORG_B)).toBe(true);
  });

  // AC membership-sync.ac5
  it('invalidate after an unlink reports stale at once, closes every member connection of the org, and stays stale while unreachable', async () => {
    const other: MemberRecordRef = { id: 'tok-2', memberUserId: OTHER_USER, memberLogin: 'hubot', orgId: ORG_A };
    const elsewhere: MemberRecordRef = { id: 'tok-3', memberUserId: USER, memberLogin: 'octo', orgId: ORG_B };
    const h = harness([RECORD, other, elsewhere]);
    h.orgAnswer.set(ORG_A, orgDetail(ORG_A, [member(USER, [{ scope: 'instance', projectId: null, role: 'editor' }]), member(OTHER_USER, [])]));
    h.orgAnswer.set(ORG_B, orgDetail(ORG_B, [member(USER, [])]));
    const service = createTeamMembership(h.deps);
    await service.refreshNow();
    expect(service.isFresh(ORG_A)).toBe(true);

    h.links = {};
    h.orgAnswer.set(ORG_A, { ok: false, kind: 'unreachable', detail: 'down' });
    service.invalidate(ORG_A);
    expect(service.isFresh(ORG_A)).toBe(false);
    expect(service.effectiveRole(ORG_A, USER, 'alpha')).toEqual({ fresh: false });
    expect(h.close.mock.calls.map(([id]) => id).sort()).toEqual(['tok-1', 'tok-2']);

    await service.refreshNow(ORG_A);
    expect(service.isFresh(ORG_A)).toBe(false);
    expect(service.isFresh(ORG_B)).toBe(true);
    expect(h.close).toHaveBeenCalledTimes(2);
  });

  it('becomes fresh again after invalidate only when an A3 read succeeds', async () => {
    const h = harness([RECORD]);
    h.orgAnswer.set(ORG_A, orgDetail(ORG_A, [member(USER, [{ scope: 'instance', projectId: null, role: 'viewer' }])]));
    const service = createTeamMembership(h.deps);
    await service.refreshNow();
    service.invalidate(ORG_A);
    expect(service.isFresh(ORG_A)).toBe(false);
    await service.refreshNow(ORG_A);
    expect(service.isFresh(ORG_A)).toBe(true);
    expect(h.close).toHaveBeenCalledTimes(1);
  });

  it('keeps the old snapshot when the host is signed out', async () => {
    const h = harness([RECORD]);
    h.orgAnswer.set(ORG_A, orgDetail(ORG_A, [member(USER, [{ scope: 'instance', projectId: null, role: 'viewer' }])]));
    const service = createTeamMembership(h.deps);
    await service.refreshNow();
    h.deps.readAccount = async () => null;
    await service.refreshNow();
    expect(service.isFresh(ORG_A)).toBe(true);
    expect(h.getOrg).toHaveBeenCalledTimes(1);
  });

  // D-27 / membership-sync.ac5: a read that was in flight when the org was invalidated never revives it.
  it('discards an A3 answer that was in flight when the org was invalidated', async () => {
    const h = harness([RECORD]);
    h.orgAnswer.set(ORG_A, orgDetail(ORG_A, [member(USER, [{ scope: 'instance', projectId: null, role: 'editor' }])]));
    const service = createTeamMembership(h.deps);
    await service.refreshNow();
    expect(service.isFresh(ORG_A)).toBe(true);

    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const before = orgDetail(ORG_A, [member(USER, [{ scope: 'instance', projectId: null, role: 'editor' }])]);
    h.getOrg.mockImplementationOnce(async () => {
      await gate;
      return before;
    });
    const inFlight = service.refreshNow();
    await vi.advanceTimersByTimeAsync(0);
    service.invalidate(ORG_A);
    h.orgAnswer.set(ORG_A, { ok: false, kind: 'unreachable', detail: 'down' });
    const after = service.refreshNow(ORG_A);
    release();
    await inFlight;
    await after;
    expect(service.isFresh(ORG_A)).toBe(false);
    expect(service.effectiveRole(ORG_A, USER, 'alpha')).toEqual({ fresh: false });
  });
});
