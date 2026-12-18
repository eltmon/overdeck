import { describe, expect, it, vi } from 'vitest';
import type { AccountRecord } from '../../../../lib/account/store.js';
import type { TeamLink } from '../../../../lib/teams/team-links.js';
import { ProjectTeamService, type ProjectTeamDeps } from '../project-team.js';

const TOKEN = `odd_${'a'.repeat(64)}`;
const ACCOUNT: AccountRecord = {
  v: 1,
  baseUrl: 'https://overdeck.test',
  accessToken: TOKEN,
  deviceId: 'd1',
  label: 'Linux device',
  githubLogin: 'alice',
  githubId: 100,
  signedInAt: '2026-12-01T00:00:00.000Z',
};
const LINK: TeamLink = { orgId: 'o1', projectId: 'p1', linkedAt: '2026-12-01T00:00:00.000Z' };
const ORG = { orgId: 'o1', name: 'Platform', createdBy: 'u-alice', createdAt: 1 };
const PROJECT = { projectId: 'p1', orgId: 'o1', name: 'overdeck', repo: null, registeredBy: 'u-alice', registeredAt: 1 };
const MEMBERSHIP = { ok: true as const, orgId: 'o1', projectId: 'p1', orgRole: 'owner' as const, access: 'owner' as const, accessSource: 'instance' as const };
const MEMBERS = [{ userId: 'u-alice', githubLogin: 'alice', orgRole: 'owner' as const, joinedAt: 1, access: [] }];

function harness(opts: { links?: Record<string, TeamLink>; account?: AccountRecord | null | Error } = {}) {
  const links: Record<string, TeamLink> = { ...(opts.links ?? {}) };
  const clientCalls: string[] = [];
  const ok = <T>(name: string, value: T) =>
    vi.fn(async () => {
      clientCalls.push(name);
      return { ok: true as const, value };
    });
  const client = {
    createOrg: ok('createOrg', { org: ORG, project: PROJECT, membership: MEMBERSHIP }),
    listOrgs: ok('listOrgs', { orgs: [{ orgId: 'o1', name: 'Platform', orgRole: 'owner' as const }] }),
    getOrg: ok('getOrg', { org: ORG, projects: [PROJECT], members: MEMBERS, invitations: [] }),
    registerProject: ok('registerProject', { project: { ...PROJECT, projectId: 'p2' } }),
    getMembership: ok('getMembership', MEMBERSHIP),
    createInvitation: ok('createInvitation', { invitationId: 'i1', code: `odi_${'c'.repeat(64)}`, expiresAt: 9, invitee: { githubId: 200, githubLogin: 'bob' } }),
    revokeInvitation: ok('revokeInvitation', undefined),
    acceptInvitation: ok('acceptInvitation', { org: ORG, project: PROJECT, membership: MEMBERSHIP }),
    changeOrgRole: ok('changeOrgRole', { member: MEMBERS[0]! }),
    setAccess: ok('setAccess', { member: MEMBERS[0]! }),
    removeMember: ok('removeMember', undefined),
    listEvents: ok('listEvents', { events: [] }),
  };
  const setTeamLink = vi.fn(async (key: string, link: TeamLink) => {
    links[key] = link;
  });
  const deps: ProjectTeamDeps = {
    readAccount: async () => {
      if (opts.account instanceof Error) throw opts.account;
      return opts.account === undefined ? ACCOUNT : opts.account;
    },
    getMe: async () => ({
      ok: true,
      me: { userId: 'u-alice', githubId: 100, githubLogin: 'alice', deviceId: 'd1', entitlement: {} as never, access: { status: 'active', expiresAt: null } },
    }),
    readTeamLinks: async () => ({ ...links }),
    setTeamLink,
    removeTeamLink: vi.fn(async (key: string) => {
      const had = key in links;
      delete links[key];
      return had;
    }),
    client: client as unknown as ProjectTeamDeps['client'],
    now: () => Date.UTC(2026, 11, 2),
  };
  return { service: new ProjectTeamService(deps), client, clientCalls, links, setTeamLink };
}

describe('project team service (PAN-2608)', () => {
  it('an unlinked project is local and calls nothing remote', async () => {
    const { service, clientCalls } = harness();
    expect(await service.view('overdeck')).toEqual({ state: 'local', signedIn: true });
    expect(await harness({ account: null }).service.view('overdeck')).toEqual({ state: 'local', signedIn: false });
    expect(clientCalls).toEqual([]);
  });

  it('a linked project is unavailable when signed out, on an older service, unreachable, or refused', async () => {
    expect(await harness({ links: { overdeck: LINK }, account: null }).service.view('overdeck')).toEqual({ state: 'unavailable', reason: 'signed-out' });
    const unreadable = harness({ links: { overdeck: LINK }, account: new Error('Cannot read account.json') });
    expect(await unreadable.service.view('overdeck')).toEqual({ state: 'unavailable', reason: 'signed-out' });

    for (const [failure, reason] of [
      [{ ok: false, kind: 'unsupported' }, 'unsupported'],
      [{ ok: false, kind: 'unreachable', detail: 'x' }, 'unreachable'],
      [{ ok: false, kind: 'unauthorized', error: 'device_revoked' }, 'account-refused'],
      [{ ok: false, kind: 'refused', status: 403, error: 'grant_expired' }, 'account-refused'],
    ] as const) {
      const h = harness({ links: { overdeck: LINK } });
      h.client.getMembership.mockResolvedValueOnce(failure as never);
      expect(await h.service.view('overdeck')).toEqual({ state: 'unavailable', reason });
    }
  });

  it('a refusal that the caller is no longer a member is denied', async () => {
    const h = harness({ links: { overdeck: LINK } });
    h.client.getMembership.mockResolvedValueOnce({ ok: false, kind: 'refused', status: 403, error: 'not_a_member' } as never);
    expect(await h.service.view('overdeck')).toEqual({ state: 'denied', reason: 'not_a_member' });
    const gone = harness({ links: { overdeck: LINK } });
    gone.client.getOrg.mockResolvedValueOnce({ ok: false, kind: 'refused', status: 404, error: 'org_not_found' } as never);
    expect(await gone.service.view('overdeck')).toEqual({ state: 'denied', reason: 'org_not_found' });
  });

  it('a linked member sees the shared view with its own role', async () => {
    const { service } = harness({ links: { overdeck: LINK } });
    expect(await service.view('overdeck')).toEqual({
      state: 'shared',
      org: { orgId: 'o1', name: 'Platform' },
      project: { projectId: 'p1', name: 'overdeck' },
      me: { userId: 'u-alice', orgRole: 'owner', access: 'owner' },
      members: MEMBERS,
      invitations: [],
      canManage: true,
    });
  });

  it('join writes exactly one link with the returned org and project; share and join refuse a linked project with no client call', async () => {
    const h = harness();
    expect(await h.service.join('overdeck', `odi_${'c'.repeat(64)}`)).toEqual({ ok: true, value: { orgId: 'o1', projectId: 'p1' } });
    expect(h.setTeamLink).toHaveBeenCalledTimes(1);
    expect(h.links).toEqual({ overdeck: { orgId: 'o1', projectId: 'p1', linkedAt: '2026-12-02T00:00:00.000Z' } });

    const linked = harness({ links: { overdeck: LINK } });
    expect(await linked.service.share('overdeck', { teamName: 'T', projectName: 'overdeck' })).toEqual({ ok: false, status: 409, error: 'already-linked' });
    expect(await linked.service.join('overdeck', 'odi_x')).toEqual({ ok: false, status: 409, error: 'already-linked' });
    expect(linked.clientCalls).toEqual([]);
  });

  it('a failed join or share writes no link and maps the failure to an HTTP answer', async () => {
    const h = harness();
    h.client.acceptInvitation.mockResolvedValueOnce({ ok: false, kind: 'refused', status: 410, error: 'invitation_expired' } as never);
    expect(await h.service.join('overdeck', 'odi_x')).toEqual({ ok: false, status: 410, error: 'invitation_expired' });
    h.client.createOrg.mockResolvedValueOnce({ ok: false, kind: 'unsupported' } as never);
    expect(await h.service.share('overdeck', { teamName: 'T', projectName: 'overdeck' })).toEqual({ ok: false, status: 501, error: 'unsupported' });
    h.client.createOrg.mockResolvedValueOnce({ ok: false, kind: 'unauthorized', error: 'device_revoked' } as never);
    expect(await h.service.share('overdeck', { teamName: 'T', projectName: 'overdeck' })).toEqual({ ok: false, status: 409, error: 'account-refused' });
    expect(await harness({ account: null }).service.join('overdeck', 'odi_x')).toEqual({ ok: false, status: 409, error: 'signed-out' });
    expect(h.setTeamLink).not.toHaveBeenCalled();
  });

  it('unlink removes the link and calls the service zero times', async () => {
    const h = harness({ links: { overdeck: LINK, docs: LINK } });
    expect(await h.service.unlink('overdeck')).toEqual({ ok: true, value: { removed: true } });
    expect(h.links).toEqual({ docs: LINK });
    expect(h.clientCalls).toEqual([]);
  });

  it('link writes the link only after A5 answers a membership, registering a new project first when asked', async () => {
    const refused = harness();
    refused.client.getMembership.mockResolvedValueOnce({ ok: false, kind: 'refused', status: 403, error: 'not_a_member' } as never);
    expect(await refused.service.link('overdeck', { orgId: 'o1', projectId: 'p1' })).toEqual({ ok: false, status: 403, error: 'not_a_member' });
    expect(refused.setTeamLink).not.toHaveBeenCalled();

    const ok = harness();
    expect(await ok.service.link('overdeck', { orgId: 'o1', projectId: 'p1' })).toEqual({ ok: true, value: { orgId: 'o1', projectId: 'p1' } });
    expect(ok.setTeamLink).toHaveBeenCalledTimes(1);

    const fresh = harness();
    expect(await fresh.service.link('overdeck', { orgId: 'o1', newProjectName: 'overdeck' })).toEqual({ ok: true, value: { orgId: 'o1', projectId: 'p2' } });
    expect(fresh.clientCalls).toEqual(['registerProject', 'getMembership']);
  });

  it('choices lists each team with its projects', async () => {
    const { service } = harness();
    expect(await service.choices()).toEqual({
      ok: true,
      value: { orgs: [{ orgId: 'o1', name: 'Platform', orgRole: 'owner', projects: [{ projectId: 'p1', name: 'overdeck' }] }] },
    });
  });

  it('member actions need a link and act on the linked org project', async () => {
    expect(await harness().service.removeMember('overdeck', 'u-bob')).toEqual({ ok: false, status: 409, error: 'not-linked' });
    const h = harness({ links: { overdeck: LINK } });
    await h.service.invite('overdeck', { githubLogin: 'bob', orgRole: 'member', access: { scope: 'project', role: 'editor' } });
    expect(h.client.createInvitation).toHaveBeenCalledWith(ACCOUNT.baseUrl, TOKEN, 'o1', {
      githubLogin: 'bob',
      projectId: 'p1',
      orgRole: 'member',
      access: { scope: 'project', role: 'editor' },
    });
    await h.service.updateMember('overdeck', 'u-bob', { orgRole: 'admin', access: { scope: 'project', role: 'viewer' } });
    expect(h.client.changeOrgRole).toHaveBeenCalledWith(ACCOUNT.baseUrl, TOKEN, 'o1', 'u-bob', 'admin');
    expect(h.client.setAccess).toHaveBeenCalledWith(ACCOUNT.baseUrl, TOKEN, 'o1', 'u-bob', { scope: 'project', role: 'viewer', projectId: 'p1' });
    expect(await h.service.updateMember('overdeck', 'u-bob', {})).toEqual({ ok: false, status: 400, error: 'invalid_request', field: 'body' });
    await h.service.history('overdeck', 50);
    expect(h.client.listEvents).toHaveBeenCalledWith(ACCOUNT.baseUrl, TOKEN, 'o1', 50);
  });
});
