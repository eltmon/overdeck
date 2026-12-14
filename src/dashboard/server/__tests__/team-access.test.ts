/**
 * PAN-630 authorize-contract: the pure `authorizeWorkspace` contract with two
 * stub orgs. Org A links projects `alpha` (A1) and `apex`; org B links `beta` (B1).
 */
import { describe, expect, it } from 'vitest';

import {
  ACTION_MIN_ROLE,
  type AccessRole,
  authorizeWorkspace,
  type Principal,
  type TeamAccessDeps,
  type TeamAction,
  type TeamResource,
} from '../team-access.js';

const ORG_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const ORG_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const VIEWER_A = '11111111-1111-4111-8111-111111111111';
const EDITOR_A = '22222222-2222-4222-8222-222222222222';
const OWNER_A = '33333333-3333-4333-8333-333333333333';

const LINKS: Record<string, string> = { alpha: ORG_A, apex: ORG_A, beta: ORG_B };
const ROLES: Record<string, Record<string, AccessRole | null>> = {
  [VIEWER_A]: { alpha: 'viewer', apex: null },
  [EDITOR_A]: { alpha: 'editor' },
  [OWNER_A]: { alpha: 'owner' },
};
const ISSUES: Record<string, string> = { 'ALP-1': 'alpha', 'BET-1': 'beta' };
const AGENTS: Record<string, string> = { 'agent-alp-1': 'ALP-1', 'agent-bet-1': 'BET-1' };

function stubDeps(fresh = true): TeamAccessDeps {
  return {
    effectiveRole(orgId, userId, projectKey) {
      if (!fresh) return { fresh: false };
      const linked = LINKS[projectKey] === orgId;
      return { fresh: true, linked, role: linked ? ROLES[userId]?.[projectKey] ?? null : null };
    },
    projectExists: (projectKey) => projectKey in LINKS,
    issueProject: (issueId) => ISSUES[issueId] ?? null,
    agentIssue: (agentId) => AGENTS[agentId] ?? null,
  };
}

function member(userId: string, orgId = ORG_A): Principal {
  return { kind: 'member', tokenId: `tok-${userId}`, userId, orgId, login: `login-${userId.slice(0, 4)}` };
}

const A1: TeamResource = { kind: 'project', projectKey: 'alpha' };
const B1: TeamResource = { kind: 'project', projectKey: 'beta' };

describe('access applies the configured behavior', () => {
  it('maps each action to its minimum role', () => {
    expect(ACTION_MIN_ROLE).toEqual({ read: 'viewer', act: 'editor', own: 'owner' });
  });

  // AC authorize-contract.ac1
  it('lets an org-A viewer read A1, refuses it act with role-too-low and B1 with not-shared', () => {
    const deps = stubDeps();
    expect(authorizeWorkspace(member(VIEWER_A), A1, 'read', deps)).toEqual({ ok: true, projectKey: 'alpha', role: 'viewer' });
    expect(authorizeWorkspace(member(VIEWER_A), A1, 'act', deps)).toEqual({ ok: false, status: 403, reason: 'role-too-low' });
    for (const action of ['read', 'act', 'own'] as TeamAction[]) {
      expect(authorizeWorkspace(member(VIEWER_A), B1, action, deps)).toEqual({ ok: false, status: 403, reason: 'not-shared' });
    }
  });

  it('refuses a linked project where the member has no effective access with no-access', () => {
    expect(authorizeWorkspace(member(VIEWER_A), { kind: 'project', projectKey: 'apex' }, 'read', stubDeps())).toEqual({ ok: false, status: 403, reason: 'no-access' });
  });

  // AC authorize-contract.ac2
  it('lets an editor act but not own, and an owner both', () => {
    const deps = stubDeps();
    expect(authorizeWorkspace(member(EDITOR_A), A1, 'act', deps)).toEqual({ ok: true, projectKey: 'alpha', role: 'editor' });
    expect(authorizeWorkspace(member(EDITOR_A), A1, 'own', deps)).toEqual({ ok: false, status: 403, reason: 'role-too-low' });
    expect(authorizeWorkspace(member(OWNER_A), A1, 'act', deps)).toEqual({ ok: true, projectKey: 'alpha', role: 'owner' });
    expect(authorizeWorkspace(member(OWNER_A), A1, 'own', deps)).toEqual({ ok: true, projectKey: 'alpha', role: 'owner' });
  });

  it('resolves an issue, an agent and a terminal session of A1 to alpha', () => {
    const deps = stubDeps();
    expect(authorizeWorkspace(member(EDITOR_A), { kind: 'issue', projectKey: 'alpha', issueId: 'ALP-1' }, 'act', deps)).toMatchObject({ ok: true, projectKey: 'alpha' });
    expect(authorizeWorkspace(member(EDITOR_A), { kind: 'agent', projectKey: 'alpha', agentId: 'agent-alp-1' }, 'act', deps)).toMatchObject({ ok: true, projectKey: 'alpha' });
    expect(authorizeWorkspace(member(EDITOR_A), { kind: 'session', sessionName: 'agent-alp-1' }, 'act', deps)).toMatchObject({ ok: true, projectKey: 'alpha' });
    expect(authorizeWorkspace(member(EDITOR_A), { kind: 'session', sessionName: 'agent-bet-1' }, 'act', deps)).toEqual({ ok: false, status: 403, reason: 'not-shared' });
  });

  // AC authorize-contract.ac3
  it.each<[string, TeamResource]>([
    ['an issue whose prefix maps to another project', { kind: 'issue', projectKey: 'alpha', issueId: 'BET-1' }],
    ['an issue that maps to no project', { kind: 'issue', projectKey: 'alpha', issueId: 'ZZZ-1' }],
    ['an agent with no state', { kind: 'agent', projectKey: 'alpha', agentId: 'agent-gone' }],
    ['an agent of another project', { kind: 'agent', projectKey: 'alpha', agentId: 'agent-bet-1' }],
    ['an unknown session', { kind: 'session', sessionName: 'reauth-x' }],
    ['an unknown project', { kind: 'project', projectKey: 'missing' }],
  ])('refuses %s with no-project-context', (_label, resource) => {
    expect(authorizeWorkspace(member(OWNER_A), resource, 'read', stubDeps())).toEqual({ ok: false, status: 403, reason: 'no-project-context' });
  });

  // AC authorize-contract.ac4
  it('answers 503 team-unavailable for a member when the snapshot is stale', () => {
    const deps = stubDeps(false);
    for (const principal of [member(VIEWER_A), member(OWNER_A), member(EDITOR_A, ORG_B)]) {
      expect(authorizeWorkspace(principal, A1, 'read', deps)).toEqual({ ok: false, status: 503, reason: 'team-unavailable' });
    }
  });

  // AC authorize-contract.ac4
  it('answers ok for an operator principal on every resource and action, stale snapshot or not', () => {
    const resources: TeamResource[] = [A1, B1, { kind: 'project', projectKey: 'missing' }, { kind: 'issue', projectKey: 'alpha', issueId: 'BET-1' },
      { kind: 'agent', projectKey: 'beta', agentId: 'agent-gone' }, { kind: 'session', sessionName: 'reauth-x' }];
    for (const deps of [stubDeps(), stubDeps(false)]) {
      for (const resource of resources) {
        for (const action of ['read', 'act', 'own'] as TeamAction[]) {
          expect(authorizeWorkspace({ kind: 'operator' }, resource, action, deps)).toMatchObject({ ok: true, role: 'operator' });
        }
      }
    }
  });
});
