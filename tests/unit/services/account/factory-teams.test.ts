/**
 * Organizations: durable membership, access roles and invitations (PRD PAN-2608 AC-1, AC-2).
 * Drives handle() through the account harness; time comes from the injected clock.
 */
import { describe, expect, it } from 'vitest';
import { mintDevice } from '../../../../services/account/src/devices.ts';
import { acceptInvitation, TEAM_CHANGES_PER_DAY } from '../../../../services/account/src/factory-teams.ts';
import type { Env } from '../../../../services/account/src/env.ts';
import { addGrant } from '../../../../services/account/src/grants.ts';
import { dumpAllTables } from './helpers/d1.ts';
import { call, dbOf, makeDeps, makeEnv, makeRc, type TestDeps } from './helpers/harness.ts';

const ENV_A = '11111111-2222-4333-8444-555555555555';
const WEEK = 604_800_000;
const ORG_TABLES = ['orgs', 'org_members', 'org_projects', 'org_access', 'org_invitations', 'org_events'] as const;

interface Person {
  userId: string;
  githubId: number;
  login: string;
  token: string;
  deviceId: string;
}

async function setup() {
  const env = makeEnv();
  const deps = makeDeps({ now: Date.UTC(2026, 11, 1, 12) });
  const rc = makeRc({ env, deps });
  const people: Record<string, Person> = {};
  for (const [i, login] of ['alice', 'bob', 'carol', 'dave'].entries()) {
    const githubId = 100 + i;
    const userId = `u-${login}`;
    await rc.env.DB.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)').bind(userId, githubId, login, deps.now()).run();
    await addGrant(rc, githubId, login, {}, 'admin-add');
    const minted = await mintDevice(rc, userId, 'linux-x64', ENV_A);
    people[login] = { userId, githubId, login, token: minted.token, deviceId: minted.deviceId };
  }
  return { env, deps, people: people as Record<'alice' | 'bob' | 'carol' | 'dave', Person> };
}

function api(env: Env, deps: TestDeps, token: string, method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  return call(method, path, {
    env,
    deps,
    headers: { Authorization: `Bearer ${token}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }), ...headers },
    body: body === undefined ? null : JSON.stringify(body),
  });
}

interface Created {
  org: { orgId: string; name: string };
  project: { projectId: string; name: string };
  membership: Record<string, unknown>;
}

async function createOrg(env: Env, deps: TestDeps, owner: Person): Promise<Created> {
  const res = await api(env, deps, owner.token, 'POST', '/v1/orgs', { name: 'Platform', project: { name: 'overdeck', repo: 'eltmon/overdeck' } });
  expect(res.status).toBe(201);
  return (await res.json()) as Created;
}

/** Writes a member row (and optional access rows) directly; the invitation routes are tested on their own. */
async function addMember(env: Env, orgId: string, person: Person, orgRole: string, access: Array<{ scope: string; projectId?: string; role: string }> = []) {
  const db = dbOf(env);
  await db.prepare('INSERT INTO org_members (org_id, user_id, org_role, joined_at) VALUES (?, ?, ?, ?)').bind(orgId, person.userId, orgRole, 1).run();
  for (const row of access) {
    await db
      .prepare('INSERT INTO org_access (org_id, user_id, scope, project_id, access_role, set_at) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(orgId, person.userId, row.scope, row.projectId ?? '', row.role, 1)
      .run();
  }
}

async function counts(env: Env): Promise<Record<string, number>> {
  const out: Record<string, number> = {};
  for (const table of ORG_TABLES) out[table] = (await dbOf(env).prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<number>('n')) ?? -1;
  return out;
}

interface Invitation {
  invitationId: string;
  code: string;
  expiresAt: number;
  invitee: { githubId: number; githubLogin: string };
}

async function invite(env: Env, deps: TestDeps, inviter: Person, orgId: string, body: Record<string, unknown>) {
  return api(env, deps, inviter.token, 'POST', `/v1/orgs/${orgId}/invitations`, body);
}

async function inviteOk(env: Env, deps: TestDeps, inviter: Person, orgId: string, body: Record<string, unknown>): Promise<Invitation> {
  const res = await invite(env, deps, inviter, orgId, body);
  expect(res.status).toBe(201);
  return (await res.json()) as Invitation;
}

function accept(env: Env, deps: TestDeps, person: Person, code: string) {
  return api(env, deps, person.token, 'POST', '/v1/invitations/accept', { code });
}

async function eventCount(env: Env, action?: string): Promise<number> {
  const db = dbOf(env);
  const row = action === undefined ? db.prepare('SELECT COUNT(*) AS n FROM org_events') : db.prepare('SELECT COUNT(*) AS n FROM org_events WHERE action = ?').bind(action);
  return (await row.first<number>('n')) ?? -1;
}

describe('teams applies the configured behavior', () => {
  it('A1 creates an org whose creator resolves org role owner with instance owner access', async () => {
    const { env, deps, people } = await setup();
    const created = await createOrg(env, deps, people.alice);
    expect(created.org).toMatchObject({ name: 'Platform', createdBy: 'u-alice', createdAt: deps.now() });
    expect(created.project).toMatchObject({ name: 'overdeck', repo: 'eltmon/overdeck', orgId: created.org.orgId, registeredBy: 'u-alice' });
    const expected = { ok: true, orgId: created.org.orgId, projectId: created.project.projectId, orgRole: 'owner', access: 'owner', accessSource: 'instance' };
    expect(created.membership).toEqual(expected);

    const res = await api(env, deps, people.alice.token, 'GET', `/v1/orgs/${created.org.orgId}/membership?project=${created.project.projectId}`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(expected);

    const events = (await dbOf(env).prepare('SELECT action, actor_id, subject_id, detail FROM org_events ORDER BY event_id').all()).results;
    expect(events).toEqual([
      { action: 'org.created', actor_id: 'u-alice', subject_id: 'u-alice', detail: JSON.stringify({ orgRole: 'owner', access: 'owner' }) },
      { action: 'project.registered', actor_id: 'u-alice', subject_id: null, detail: JSON.stringify({ projectId: created.project.projectId }) },
    ]);
  });

  it('A1 refuses a bad body with the field name and writes nothing', async () => {
    const { env, deps, people } = await setup();
    const cases: Array<[unknown, string]> = [
      [{ name: '', project: { name: 'p' } }, 'name'],
      [{ name: 'x'.repeat(81), project: { name: 'p' } }, 'name'],
      [{ name: 'Team' }, 'project'],
      [{ name: 'Team', project: { name: '  ' } }, 'project.name'],
      [{ name: 'Team', project: { name: 'p', repo: 'not a repo' } }, 'project.repo'],
    ];
    for (const [body, field] of cases) {
      const res = await api(env, deps, people.alice.token, 'POST', '/v1/orgs', body);
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(await res.json()).toEqual({ error: 'invalid_request', field });
    }
    const notJson = await call('POST', '/v1/orgs', { env, deps, headers: { Authorization: `Bearer ${people.alice.token}` }, body: 'nope' });
    expect(await notJson.json()).toEqual({ error: 'invalid_request', field: 'body' });
    expect(Object.values(await counts(env)).every((n) => n === 0)).toBe(true);
  });

  it('every org route refuses a missing or unknown device token with 401', async () => {
    const { env, deps } = await setup();
    for (const [method, path] of [
      ['POST', '/v1/orgs'],
      ['GET', '/v1/orgs'],
      ['GET', '/v1/orgs/o1'],
      ['POST', '/v1/orgs/o1/projects'],
      ['GET', '/v1/orgs/o1/membership'],
      ['POST', '/v1/orgs/o1/invitations'],
      ['DELETE', '/v1/orgs/o1/invitations/i1'],
      ['POST', '/v1/invitations/accept'],
      ['PATCH', '/v1/orgs/o1/members/u1'],
      ['PUT', '/v1/orgs/o1/members/u1/access'],
      ['DELETE', '/v1/orgs/o1/members/u1'],
      ['GET', '/v1/orgs/o1/events'],
    ] as const) {
      const res = await call(method, path, { env, deps });
      expect(res.status, `${method} ${path}`).toBe(401);
    }
  });

  it('a non-member resolves 403 not_a_member, and an admin with no access row resolves access null', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    const outsider = await api(env, deps, people.bob.token, 'GET', `/v1/orgs/${org.orgId}/membership?project=${project.projectId}`);
    expect(outsider.status).toBe(403);
    expect(await outsider.json()).toEqual({ error: 'not_a_member' });
    // A non-member learns nothing about the org's projects either.
    const unknownProject = await api(env, deps, people.bob.token, 'GET', `/v1/orgs/${org.orgId}/membership?project=nope`);
    expect(await unknownProject.json()).toEqual({ error: 'not_a_member' });

    await addMember(env, org.orgId, people.bob, 'admin');
    const admin = await api(env, deps, people.bob.token, 'GET', `/v1/orgs/${org.orgId}/membership?project=${project.projectId}`);
    expect(admin.status).toBe(200);
    expect(await admin.json()).toEqual({ ok: true, orgId: org.orgId, projectId: project.projectId, orgRole: 'admin', access: null, accessSource: null });
  });

  it('unknown org, dissolved org and unknown project answer 404 with the reason', async () => {
    const { env, deps, people } = await setup();
    const { org } = await createOrg(env, deps, people.alice);
    const unknownProject = await api(env, deps, people.alice.token, 'GET', `/v1/orgs/${org.orgId}/membership?project=nope`);
    expect(unknownProject.status).toBe(404);
    expect(await unknownProject.json()).toEqual({ error: 'project_not_found' });
    const unknownOrg = await api(env, deps, people.alice.token, 'GET', '/v1/orgs/nope/membership');
    expect(unknownOrg.status).toBe(404);
    expect(await unknownOrg.json()).toEqual({ error: 'org_not_found' });
    const emptyProject = await api(env, deps, people.alice.token, 'GET', `/v1/orgs/${org.orgId}/membership?project=`);
    expect(await emptyProject.json()).toEqual({ error: 'invalid_request', field: 'project' });

    await dbOf(env).prepare('UPDATE orgs SET dissolved_at = 1 WHERE org_id = ?').bind(org.orgId).run();
    for (const path of [`/v1/orgs/${org.orgId}`, `/v1/orgs/${org.orgId}/membership`]) {
      const res = await api(env, deps, people.alice.token, 'GET', path);
      expect(res.status, path).toBe(404);
      expect(await res.json()).toEqual({ error: 'org_not_found' });
    }
    const list = await api(env, deps, people.alice.token, 'GET', '/v1/orgs');
    expect(await list.json()).toEqual({ orgs: [] });
  });

  it('a project row outranks a lower instance row only for its own project', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    const second = await api(env, deps, people.alice.token, 'POST', `/v1/orgs/${org.orgId}/projects`, { name: 'docs' });
    expect(second.status).toBe(201);
    const other = ((await second.json()) as { project: { projectId: string } }).project;

    await addMember(env, org.orgId, people.carol, 'member', [
      { scope: 'instance', role: 'viewer' },
      { scope: 'project', projectId: project.projectId, role: 'editor' },
    ]);
    const own = await api(env, deps, people.carol.token, 'GET', `/v1/orgs/${org.orgId}/membership?project=${project.projectId}`);
    expect(await own.json()).toMatchObject({ orgRole: 'member', access: 'editor', accessSource: 'project' });
    const elsewhere = await api(env, deps, people.carol.token, 'GET', `/v1/orgs/${org.orgId}/membership?project=${other.projectId}`);
    expect(await elsewhere.json()).toMatchObject({ orgRole: 'member', access: 'viewer', accessSource: 'instance' });
    const noProject = await api(env, deps, people.carol.token, 'GET', `/v1/orgs/${org.orgId}/membership`);
    expect(await noProject.json()).toEqual({ ok: true, orgId: org.orgId, projectId: null, orgRole: 'member', access: 'viewer', accessSource: 'instance' });

    // A higher instance row is not lowered by a lower project row.
    await addMember(env, org.orgId, people.dave, 'member', [
      { scope: 'instance', role: 'editor' },
      { scope: 'project', projectId: project.projectId, role: 'viewer' },
    ]);
    const dave = await api(env, deps, people.dave.token, 'GET', `/v1/orgs/${org.orgId}/membership?project=${project.projectId}`);
    expect(await dave.json()).toMatchObject({ access: 'editor', accessSource: 'instance' });
  });

  it('session control cannot raise project privileges: a viewer stays viewer with a session-role header and query', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    await addMember(env, org.orgId, people.bob, 'member', [{ scope: 'project', projectId: project.projectId, role: 'viewer' }]);
    const res = await api(env, deps, people.bob.token, 'GET', `/v1/orgs/${org.orgId}/membership?project=${project.projectId}&sessionRole=controller`, undefined, {
      'X-Overdeck-Share-Role': 'controller',
    });
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({ ok: true, orgId: org.orgId, projectId: project.projectId, orgRole: 'member', access: 'viewer', accessSource: 'project' });
  });

  it('A2 lists only the caller’s live orgs with its org role', async () => {
    const { env, deps, people } = await setup();
    const first = await createOrg(env, deps, people.alice);
    deps.clock.advance(1_000);
    const second = await createOrg(env, deps, people.bob);
    await addMember(env, second.org.orgId, people.alice, 'member');
    const alice = await api(env, deps, people.alice.token, 'GET', '/v1/orgs');
    expect(alice.status).toBe(200);
    expect(await alice.json()).toEqual({
      // Earliest membership first: addMember writes joined_at 1.
      orgs: [
        { orgId: second.org.orgId, name: 'Platform', orgRole: 'member' },
        { orgId: first.org.orgId, name: 'Platform', orgRole: 'owner' },
      ],
    });
    const carol = await api(env, deps, people.carol.token, 'GET', '/v1/orgs');
    expect(await carol.json()).toEqual({ orgs: [] });
  });

  it('A3 shows projects and members to every member, and pending invitations only to an owner or admin', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    await addMember(env, org.orgId, people.bob, 'admin');
    await addMember(env, org.orgId, people.carol, 'member', [{ scope: 'project', projectId: project.projectId, role: 'editor' }]);
    await dbOf(env)
      .prepare(
        'INSERT INTO org_invitations (invitation_id, code_hash, org_id, project_id, invitee_github_id, org_role, access_scope, access_role, created_by, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .bind('inv-1', 'hash-1', org.orgId, project.projectId, people.dave.githubId, 'member', 'project', 'viewer', 'u-alice', deps.now(), deps.now() + 604_800_000)
      .run();

    const asOwner = (await (await api(env, deps, people.alice.token, 'GET', `/v1/orgs/${org.orgId}`)).json()) as Record<string, unknown>;
    expect(asOwner.org).toMatchObject({ orgId: org.orgId, name: 'Platform' });
    expect(asOwner.projects).toEqual([expect.objectContaining({ projectId: project.projectId, name: 'overdeck' })]);
    // Earliest joined first: addMember writes joined_at 1.
    expect(asOwner.members).toEqual([
      { userId: 'u-bob', githubLogin: 'bob', orgRole: 'admin', joinedAt: 1, access: [] },
      { userId: 'u-carol', githubLogin: 'carol', orgRole: 'member', joinedAt: 1, access: [{ scope: 'project', projectId: project.projectId, role: 'editor' }] },
      { userId: 'u-alice', githubLogin: 'alice', orgRole: 'owner', joinedAt: deps.now(), access: [{ scope: 'instance', projectId: null, role: 'owner' }] },
    ]);
    expect(asOwner.invitations).toEqual([
      {
        invitationId: 'inv-1',
        projectId: project.projectId,
        invitee: { githubId: people.dave.githubId, githubLogin: 'dave' },
        orgRole: 'member',
        access: { scope: 'project', role: 'viewer' },
        createdBy: 'u-alice',
        createdAt: deps.now(),
        expiresAt: deps.now() + 604_800_000,
      },
    ]);
    expect(JSON.stringify(asOwner)).not.toContain('hash-1');

    const asAdmin = (await (await api(env, deps, people.bob.token, 'GET', `/v1/orgs/${org.orgId}`)).json()) as Record<string, unknown>;
    expect(asAdmin.invitations).toHaveLength(1);
    const asMember = (await (await api(env, deps, people.carol.token, 'GET', `/v1/orgs/${org.orgId}`)).json()) as Record<string, unknown>;
    expect(asMember).not.toHaveProperty('invitations');
    expect(asMember.members).toHaveLength(3);

    const outsider = await api(env, deps, people.dave.token, 'GET', `/v1/orgs/${org.orgId}`);
    expect(outsider.status).toBe(403);
    expect(await outsider.json()).toEqual({ error: 'not_a_member' });
  });

  it('A4 registers a project for an owner or admin and refuses a member', async () => {
    const { env, deps, people } = await setup();
    const { org } = await createOrg(env, deps, people.alice);
    await addMember(env, org.orgId, people.bob, 'admin');
    await addMember(env, org.orgId, people.carol, 'member');

    const byAdmin = await api(env, deps, people.bob.token, 'POST', `/v1/orgs/${org.orgId}/projects`, { name: ' web ', repo: 'eltmon/web' });
    expect(byAdmin.status).toBe(201);
    expect(((await byAdmin.json()) as { project: unknown }).project).toMatchObject({ name: 'web', repo: 'eltmon/web', orgId: org.orgId, registeredBy: 'u-bob' });

    const before = await counts(env);
    const byMember = await api(env, deps, people.carol.token, 'POST', `/v1/orgs/${org.orgId}/projects`, { name: 'nope' });
    expect(byMember.status).toBe(403);
    expect(await byMember.json()).toEqual({ error: 'forbidden' });
    const byOutsider = await api(env, deps, people.dave.token, 'POST', `/v1/orgs/${org.orgId}/projects`, { name: 'nope' });
    expect(await byOutsider.json()).toEqual({ error: 'not_a_member' });
    const badBody = await api(env, deps, people.alice.token, 'POST', `/v1/orgs/${org.orgId}/projects`, { name: '' });
    expect(await badBody.json()).toEqual({ error: 'invalid_request', field: 'name' });
    expect(await counts(env)).toEqual(before);

    const events = (await dbOf(env).prepare("SELECT actor_id FROM org_events WHERE action = 'project.registered' ORDER BY event_id").all()).results;
    expect(events).toEqual([{ actor_id: 'u-alice' }, { actor_id: 'u-bob' }]);
  });

  it('an invitation is accepted once: member and access rows, one invitation.accepted event, then 409 invitation_used', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    const inv = await inviteOk(env, deps, people.alice, org.orgId, {
      githubLogin: '@BOB',
      projectId: project.projectId,
      orgRole: 'member',
      access: { scope: 'project', role: 'editor' },
    });
    expect(inv.code).toMatch(/^odi_[0-9a-f]{64}$/);
    expect(inv.expiresAt).toBe(deps.now() + WEEK);
    expect(inv.invitee).toEqual({ githubId: people.bob.githubId, githubLogin: 'bob' });
    // The code is stored only as its hash.
    expect(dumpAllTables(dbOf(env))).not.toContain(inv.code);

    deps.clock.advance(60_000);
    const res = await accept(env, deps, people.bob, inv.code);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      org: expect.objectContaining({ orgId: org.orgId, name: 'Platform' }),
      project: expect.objectContaining({ projectId: project.projectId, name: 'overdeck' }),
      membership: { ok: true, orgId: org.orgId, projectId: project.projectId, orgRole: 'member', access: 'editor', accessSource: 'project' },
    });
    const db = dbOf(env);
    expect(await db.prepare('SELECT org_role, joined_at FROM org_members WHERE user_id = ?').bind('u-bob').first()).toEqual({ org_role: 'member', joined_at: deps.now() });
    expect(await db.prepare('SELECT scope, project_id, access_role FROM org_access WHERE user_id = ?').bind('u-bob').first()).toEqual({
      scope: 'project',
      project_id: project.projectId,
      access_role: 'editor',
    });
    expect(await eventCount(env, 'invitation.accepted')).toBe(1);
    const after = await counts(env);

    const again = await accept(env, deps, people.bob, inv.code);
    expect(again.status).toBe(409);
    expect(await again.json()).toEqual({ error: 'invitation_used' });
    expect(await counts(env)).toEqual(after);
    expect(JSON.stringify((await db.prepare('SELECT detail FROM org_events').all()).results)).not.toContain('odi_');
  });

  it('an instance-scoped invitation writes an instance access row, and one with no access writes none', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    const viewer = await inviteOk(env, deps, people.alice, org.orgId, { githubLogin: 'bob', projectId: project.projectId, orgRole: 'member', access: { scope: 'instance', role: 'viewer' } });
    const bare = await inviteOk(env, deps, people.alice, org.orgId, { githubLogin: 'carol', projectId: project.projectId, orgRole: 'admin', access: null });
    expect(((await (await accept(env, deps, people.bob, viewer.code)).json()) as { membership: unknown }).membership).toMatchObject({ access: 'viewer', accessSource: 'instance' });
    expect(((await (await accept(env, deps, people.carol, bare.code)).json()) as { membership: unknown }).membership).toMatchObject({ orgRole: 'admin', access: null, accessSource: null });
    const rows = (await dbOf(env).prepare("SELECT user_id, scope, project_id FROM org_access WHERE user_id IN ('u-bob', 'u-carol')").all()).results;
    expect(rows).toEqual([{ user_id: 'u-bob', scope: 'instance', project_id: '' }]);
  });

  it('an invitation expires exactly seven days after it was created', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    const body = { projectId: project.projectId, orgRole: 'member', access: null };
    const forBob = await inviteOk(env, deps, people.alice, org.orgId, { ...body, githubLogin: 'bob' });
    const forCarol = await inviteOk(env, deps, people.alice, org.orgId, { ...body, githubLogin: 'carol' });

    deps.clock.advance(WEEK - 1);
    expect((await accept(env, deps, people.carol, forCarol.code)).status).toBe(200);
    deps.clock.advance(1);
    const res = await accept(env, deps, people.bob, forBob.code);
    expect(res.status).toBe(410);
    expect(await res.json()).toEqual({ error: 'invitation_expired' });
    expect(await dbOf(env).prepare('SELECT COUNT(*) AS n FROM org_members WHERE user_id = ?').bind('u-bob').first<number>('n')).toBe(0);
    expect(await dbOf(env).prepare('SELECT accepted_at FROM org_invitations WHERE invitation_id = ?').bind(forBob.invitationId).first('accepted_at')).toBeNull();
  });

  it('an accept by another account is 403 wrong_account and leaves the code usable by the invitee', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    const inv = await inviteOk(env, deps, people.alice, org.orgId, { githubLogin: 'bob', projectId: project.projectId, orgRole: 'member', access: { scope: 'project', role: 'viewer' } });
    const before = await counts(env);
    const wrong = await accept(env, deps, people.carol, inv.code);
    expect(wrong.status).toBe(403);
    expect(await wrong.json()).toEqual({ error: 'wrong_account' });
    expect(await counts(env)).toEqual(before);
    expect(await dbOf(env).prepare('SELECT accepted_at FROM org_invitations WHERE invitation_id = ?').bind(inv.invitationId).first('accepted_at')).toBeNull();
    expect((await accept(env, deps, people.bob, inv.code)).status).toBe(200);
  });

  it('A6 applies the role table and resolves the login to one live account', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    await addMember(env, org.orgId, people.bob, 'admin');
    await addMember(env, org.orgId, people.carol, 'member');
    const body = { projectId: project.projectId, access: null };
    const before = await counts(env);

    const adminInvitesAdmin = await invite(env, deps, people.bob, org.orgId, { ...body, githubLogin: 'dave', orgRole: 'admin' });
    expect(adminInvitesAdmin.status).toBe(403);
    expect(await adminInvitesAdmin.json()).toEqual({ error: 'forbidden' });
    const memberInvites = await invite(env, deps, people.carol, org.orgId, { ...body, githubLogin: 'dave', orgRole: 'member' });
    expect(await memberInvites.json()).toEqual({ error: 'forbidden' });
    const unknown = await invite(env, deps, people.bob, org.orgId, { ...body, githubLogin: 'nobody-here', orgRole: 'member' });
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'unknown_account' });
    const member = await invite(env, deps, people.alice, org.orgId, { ...body, githubLogin: 'carol', orgRole: 'member' });
    expect(member.status).toBe(409);
    expect(await member.json()).toEqual({ error: 'already_member' });
    const foreignProject = await invite(env, deps, people.alice, org.orgId, { ...body, projectId: 'p-elsewhere', githubLogin: 'dave', orgRole: 'member' });
    expect(foreignProject.status).toBe(404);
    expect(await foreignProject.json()).toEqual({ error: 'project_not_found' });
    for (const [bad, field] of [
      [{ ...body, githubLogin: 'not a login', orgRole: 'member' }, 'githubLogin'],
      [{ ...body, githubLogin: 'dave', orgRole: 'owner' }, 'orgRole'],
      [{ ...body, githubLogin: 'dave', orgRole: 'member', projectId: '' }, 'projectId'],
      [{ ...body, githubLogin: 'dave', orgRole: 'member', access: { scope: 'everywhere', role: 'viewer' } }, 'access.scope'],
      [{ ...body, githubLogin: 'dave', orgRole: 'member', access: { scope: 'project', role: 'controller' } }, 'access.role'],
    ] as const) {
      const res = await invite(env, deps, people.alice, org.orgId, bad);
      expect(await res.json(), JSON.stringify(bad)).toEqual({ error: 'invalid_request', field });
    }
    expect(await counts(env)).toEqual(before);

    // A stale login another account later took matches two rows: neither is picked.
    await dbOf(env).prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)').bind('u-dave-2', 900, 'Dave', 1).run();
    const ambiguous = await invite(env, deps, people.alice, org.orgId, { ...body, githubLogin: 'dave', orgRole: 'member' });
    expect(ambiguous.status).toBe(409);
    expect(await ambiguous.json()).toEqual({ error: 'ambiguous_login' });

    await dbOf(env).prepare('UPDATE users SET deleted_at = 1 WHERE user_id = ?').bind('u-dave-2').run();
    const ownerInvitesAdmin = await invite(env, deps, people.alice, org.orgId, { ...body, githubLogin: 'dave', orgRole: 'admin' });
    expect(ownerInvitesAdmin.status).toBe(201);
    expect(await eventCount(env, 'invitation.created')).toBe(1);
  });

  it('A7 revokes a pending invitation, which then answers 410 invitation_revoked', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    await addMember(env, org.orgId, people.carol, 'member');
    const inv = await inviteOk(env, deps, people.alice, org.orgId, { githubLogin: 'bob', projectId: project.projectId, orgRole: 'member', access: null });
    const byMember = await api(env, deps, people.carol.token, 'DELETE', `/v1/orgs/${org.orgId}/invitations/${inv.invitationId}`);
    expect(byMember.status).toBe(403);

    const res = await api(env, deps, people.alice.token, 'DELETE', `/v1/orgs/${org.orgId}/invitations/${inv.invitationId}`);
    expect(res.status).toBe(204);
    expect(await eventCount(env, 'invitation.revoked')).toBe(1);
    const accepted = await accept(env, deps, people.bob, inv.code);
    expect(accepted.status).toBe(410);
    expect(await accepted.json()).toEqual({ error: 'invitation_revoked' });
    const listed = (await (await api(env, deps, people.alice.token, 'GET', `/v1/orgs/${org.orgId}`)).json()) as { invitations: unknown[] };
    expect(listed.invitations).toEqual([]);
  });

  it('A8 answers 404 for an unknown or malformed code and 400 without one', async () => {
    const { env, deps, people } = await setup();
    const unknown = await accept(env, deps, people.bob, `odi_${'0'.repeat(64)}`);
    expect(unknown.status).toBe(404);
    expect(await unknown.json()).toEqual({ error: 'invitation_not_found' });
    expect(await (await accept(env, deps, people.bob, 'odi_short')).json()).toEqual({ error: 'invitation_not_found' });
    const missing = await api(env, deps, people.bob.token, 'POST', '/v1/invitations/accept', {});
    expect(missing.status).toBe(400);
    expect(await missing.json()).toEqual({ error: 'invalid_request', field: 'code' });
  });

  it('A8 by an existing member answers 409 already_member and leaves the code usable', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    const body = { githubLogin: 'bob', projectId: project.projectId, orgRole: 'member', access: null };
    const first = await inviteOk(env, deps, people.alice, org.orgId, body);
    const second = await inviteOk(env, deps, people.alice, org.orgId, body);
    expect((await accept(env, deps, people.bob, first.code)).status).toBe(200);
    const res = await accept(env, deps, people.bob, second.code);
    expect(res.status).toBe(409);
    expect(await res.json()).toEqual({ error: 'already_member' });
    expect(await dbOf(env).prepare('SELECT accepted_at FROM org_invitations WHERE invitation_id = ?').bind(second.invitationId).first('accepted_at')).toBeNull();
  });

  it('a member row written by a concurrent accept rolls the whole accept batch back as already_member', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    const inv = await inviteOk(env, deps, people.alice, org.orgId, { githubLogin: 'bob', projectId: project.projectId, orgRole: 'member', access: { scope: 'instance', role: 'viewer' } });
    const db = dbOf(env);
    // The concurrent accept lands after this accept's checks and before its batch.
    const racing = {
      prepare: (sql: string) => db.prepare(sql),
      batch: async (statements: Parameters<typeof db.batch>[0]) => {
        await db.prepare("INSERT INTO org_members (org_id, user_id, org_role, joined_at) VALUES (?, 'u-bob', 'member', 1)").bind(org.orgId).run();
        return db.batch(statements);
      },
    };
    const rc = makeRc({ env: { ...env, DB: racing as unknown as D1Database }, deps });
    const before = await counts(env);
    expect(await acceptInvitation(rc, { userId: 'u-bob', githubId: people.bob.githubId }, inv.code)).toEqual({ ok: false, reason: 'already_member' });
    expect(await counts(env)).toEqual({ ...before, org_members: before.org_members + 1 });
    expect(await db.prepare('SELECT accepted_at FROM org_invitations WHERE invitation_id = ?').bind(inv.invitationId).first('accepted_at')).toBeNull();
  });

  it('after A11 removes a live member, that member’s next A5 with the same token answers 403 not_a_member', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    const inv = await inviteOk(env, deps, people.alice, org.orgId, { githubLogin: 'bob', projectId: project.projectId, orgRole: 'member', access: { scope: 'project', role: 'editor' } });
    expect((await accept(env, deps, people.bob, inv.code)).status).toBe(200);
    const path = `/v1/orgs/${org.orgId}/membership?project=${project.projectId}`;
    expect((await api(env, deps, people.bob.token, 'GET', path)).status).toBe(200);

    const removed = await api(env, deps, people.alice.token, 'DELETE', `/v1/orgs/${org.orgId}/members/u-bob`);
    expect(removed.status).toBe(204);
    const after = await api(env, deps, people.bob.token, 'GET', path);
    expect(after.status).toBe(403);
    expect(await after.json()).toEqual({ error: 'not_a_member' });
    expect(await dbOf(env).prepare('SELECT COUNT(*) AS n FROM org_access WHERE user_id = ?').bind('u-bob').first<number>('n')).toBe(0);
    const event = await dbOf(env).prepare("SELECT actor_id, subject_id, detail FROM org_events WHERE action = 'member.removed'").first();
    expect(event).toEqual({ actor_id: 'u-alice', subject_id: 'u-bob', detail: JSON.stringify({ orgRole: 'member' }) });
  });

  it('removing or demoting the only owner is 409 last_owner and leaves the owner row unchanged', async () => {
    const { env, deps, people } = await setup();
    const { org } = await createOrg(env, deps, people.alice);
    await addMember(env, org.orgId, people.bob, 'admin');
    const before = await counts(env);
    const demote = await api(env, deps, people.alice.token, 'PATCH', `/v1/orgs/${org.orgId}/members/u-alice`, { orgRole: 'admin' });
    expect(demote.status).toBe(409);
    expect(await demote.json()).toEqual({ error: 'last_owner' });
    const leave = await api(env, deps, people.alice.token, 'DELETE', `/v1/orgs/${org.orgId}/members/u-alice`);
    expect(leave.status).toBe(409);
    expect(await leave.json()).toEqual({ error: 'last_owner' });
    expect(await counts(env)).toEqual(before);
    expect(await dbOf(env).prepare('SELECT org_role FROM org_members WHERE user_id = ?').bind('u-alice').first('org_role')).toBe('owner');

    // With a second owner, the first may step down; then the second is the last one.
    const promote = await api(env, deps, people.alice.token, 'PATCH', `/v1/orgs/${org.orgId}/members/u-bob`, { orgRole: 'owner' });
    expect(promote.status).toBe(200);
    expect(((await promote.json()) as { member: unknown }).member).toMatchObject({ userId: 'u-bob', githubLogin: 'bob', orgRole: 'owner' });
    expect((await api(env, deps, people.alice.token, 'PATCH', `/v1/orgs/${org.orgId}/members/u-alice`, { orgRole: 'member' })).status).toBe(200);
    expect((await api(env, deps, people.bob.token, 'DELETE', `/v1/orgs/${org.orgId}/members/u-bob`)).status).toBe(409);
    const changes = (await dbOf(env).prepare("SELECT subject_id, detail FROM org_events WHERE action = 'member.role_changed' ORDER BY event_id").all()).results;
    expect(changes).toEqual([
      { subject_id: 'u-bob', detail: JSON.stringify({ from: 'admin', to: 'owner' }) },
      { subject_id: 'u-alice', detail: JSON.stringify({ from: 'owner', to: 'member' }) },
    ]);
  });

  it('a member may remove only itself, which appends member.left', async () => {
    const { env, deps, people } = await setup();
    const { org } = await createOrg(env, deps, people.alice);
    await addMember(env, org.orgId, people.carol, 'member', [{ scope: 'instance', role: 'viewer' }]);
    await addMember(env, org.orgId, people.dave, 'member');
    const other = await api(env, deps, people.carol.token, 'DELETE', `/v1/orgs/${org.orgId}/members/u-dave`);
    expect(other.status).toBe(403);
    expect(await other.json()).toEqual({ error: 'forbidden' });
    const self = await api(env, deps, people.carol.token, 'DELETE', `/v1/orgs/${org.orgId}/members/u-carol`);
    expect(self.status).toBe(204);
    expect(await dbOf(env).prepare("SELECT actor_id, subject_id FROM org_events WHERE action = 'member.left'").first()).toEqual({ actor_id: 'u-carol', subject_id: 'u-carol' });
    expect(await dbOf(env).prepare('SELECT COUNT(*) AS n FROM org_access WHERE user_id = ?').bind('u-carol').first<number>('n')).toBe(0);
    expect(await eventCount(env, 'member.removed')).toBe(0);
  });

  it('an admin manages members only: no access change on an owner or admin, no org role change at all', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    await addMember(env, org.orgId, people.bob, 'admin');
    await addMember(env, org.orgId, people.carol, 'member');
    await addMember(env, org.orgId, people.dave, 'admin');
    const before = await counts(env);
    const access = { scope: 'project', projectId: project.projectId, role: 'editor' };

    for (const target of ['u-alice', 'u-dave', 'u-bob']) {
      const res = await api(env, deps, people.bob.token, 'PUT', `/v1/orgs/${org.orgId}/members/${target}/access`, access);
      expect(res.status, target).toBe(403);
      expect(await res.json()).toEqual({ error: 'forbidden' });
    }
    for (const [target, orgRole] of [['u-carol', 'admin'], ['u-carol', 'member'], ['u-dave', 'member']]) {
      const res = await api(env, deps, people.bob.token, 'PATCH', `/v1/orgs/${org.orgId}/members/${target}`, { orgRole });
      expect(res.status).toBe(403);
      expect(await res.json()).toEqual({ error: 'forbidden' });
    }
    expect((await api(env, deps, people.bob.token, 'DELETE', `/v1/orgs/${org.orgId}/members/u-dave`)).status).toBe(403);
    expect((await api(env, deps, people.bob.token, 'DELETE', `/v1/orgs/${org.orgId}/members/u-alice`)).status).toBe(403);
    expect((await api(env, deps, people.carol.token, 'PUT', `/v1/orgs/${org.orgId}/members/u-carol/access`, access)).status).toBe(403);
    expect(await counts(env)).toEqual(before);

    const onMember = await api(env, deps, people.bob.token, 'PUT', `/v1/orgs/${org.orgId}/members/u-carol/access`, access);
    expect(onMember.status).toBe(200);
    expect(((await onMember.json()) as { member: unknown }).member).toMatchObject({ userId: 'u-carol', access: [{ scope: 'project', projectId: project.projectId, role: 'editor' }] });
    expect((await api(env, deps, people.bob.token, 'DELETE', `/v1/orgs/${org.orgId}/members/u-carol`)).status).toBe(204);
    expect((await api(env, deps, people.bob.token, 'DELETE', `/v1/orgs/${org.orgId}/members/u-bob`)).status).toBe(204);
    expect(await dbOf(env).prepare("SELECT COUNT(*) AS n FROM org_events WHERE action = 'member.left' AND subject_id = 'u-bob'").first<number>('n')).toBe(1);
  });

  it('A10 sets, changes and removes an access row with one event each, and validates its body', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    await addMember(env, org.orgId, people.carol, 'member');
    const path = `/v1/orgs/${org.orgId}/members/u-carol/access`;
    const put = (body: unknown) => api(env, deps, people.alice.token, 'PUT', path, body);

    expect((await put({ scope: 'instance', role: 'viewer' })).status).toBe(200);
    expect((await put({ scope: 'instance', role: 'editor' })).status).toBe(200);
    const removed = await put({ scope: 'instance', role: null });
    expect(((await removed.json()) as { member: { access: unknown[] } }).member.access).toEqual([]);
    const events = (await dbOf(env).prepare("SELECT action, detail FROM org_events WHERE action LIKE 'access.%' ORDER BY event_id").all()).results;
    expect(events).toEqual([
      { action: 'access.set', detail: JSON.stringify({ scope: 'instance', projectId: null, from: null, to: 'viewer' }) },
      { action: 'access.set', detail: JSON.stringify({ scope: 'instance', projectId: null, from: 'viewer', to: 'editor' }) },
      { action: 'access.removed', detail: JSON.stringify({ scope: 'instance', projectId: null, from: 'editor', to: null }) },
    ]);

    for (const [body, field] of [
      [{ scope: 'everywhere', role: 'viewer' }, 'scope'],
      [{ scope: 'instance' }, 'role'],
      [{ scope: 'instance', role: 'controller' }, 'role'],
      [{ scope: 'project', role: 'viewer' }, 'projectId'],
      [{ scope: 'instance', projectId: project.projectId, role: 'viewer' }, 'projectId'],
    ] as const) {
      const res = await put(body);
      expect(await res.json(), JSON.stringify(body)).toEqual({ error: 'invalid_request', field });
    }
    const foreign = await put({ scope: 'project', projectId: 'p-elsewhere', role: 'viewer' });
    expect(foreign.status).toBe(404);
    expect(await foreign.json()).toEqual({ error: 'project_not_found' });
    const stranger = await api(env, deps, people.alice.token, 'PUT', `/v1/orgs/${org.orgId}/members/u-dave/access`, { scope: 'instance', role: 'viewer' });
    expect(stranger.status).toBe(404);
    expect(await stranger.json()).toEqual({ error: 'member_not_found' });
    expect(await eventCount(env)).toBe(2 + 3);
  });

  it('an account with no org keeps its /v1/me and /v1/devices responses, and no org row is written', async () => {
    const { env, deps, people } = await setup();
    const me = await api(env, deps, people.dave.token, 'GET', '/v1/me');
    expect(me.status).toBe(200);
    expect(await me.json()).toEqual({
      userId: 'u-dave',
      githubId: 103,
      githubLogin: 'dave',
      deviceId: people.dave.deviceId,
      entitlement: { plan: 'tester', storageBytesCap: 5368709120, maxDevices: null, relay: true, inbox: true, vaultMaxMachines: null, lapse: null },
      access: { status: 'active', expiresAt: null },
    });
    const devices = await api(env, deps, people.dave.token, 'GET', '/v1/devices');
    expect(devices.status).toBe(200);
    expect(await devices.json()).toEqual({
      devices: [
        { deviceId: people.dave.deviceId, label: 'Linux device', platform: 'linux-x64', environmentId: ENV_A, environmentBound: true, createdAt: deps.now(), lastUsedAt: deps.now(), current: true },
      ],
    });
    expect(await counts(env)).toEqual({ orgs: 0, org_members: 0, org_projects: 0, org_access: 0, org_invitations: 0, org_events: 0 });
  });
});

describe('the daily limit on team changes (PAN-8155)', () => {
  const DAY = 86_400_000;

  /** Alice owns the org with bob in it, carol has an invitation, and alice made exactly the limit of changes. */
  async function atTheLimit() {
    const base = await setup();
    const { env, deps, people } = base;
    const { org, project } = await createOrg(env, deps, people.alice);
    await addMember(env, org.orgId, people.bob, 'member', [{ scope: 'instance', role: 'viewer' }]);
    const body = { projectId: project.projectId, orgRole: 'member', access: null };
    const forCarol = await inviteOk(env, deps, people.alice, org.orgId, { ...body, githubLogin: 'carol' });
    const fill = async (actor: Person, n: number) => {
      const row = dbOf(env).prepare("INSERT INTO org_events (org_id, at, actor_id, action) VALUES (?, ?, ?, 'access.set')").bind(org.orgId, deps.now(), actor.userId);
      await dbOf(env).batch(Array.from({ length: n }, () => row));
    };
    return { ...base, org, project, body, forCarol, fill };
  }

  it('refuses every change that adds or gives something with 429 and writes no row', async () => {
    const { env, deps, people, org, body, forCarol, fill } = await atTheLimit();
    const alice = people.alice.token;
    // One below the limit still works and is the last one.
    await fill(people.alice, TEAM_CHANGES_PER_DAY - 1 - (await eventCount(env)));
    expect((await api(env, deps, alice, 'POST', `/v1/orgs/${org.orgId}/projects`, { name: 'last one' })).status).toBe(201);
    await fill(people.carol, TEAM_CHANGES_PER_DAY);
    const before = await counts(env);
    const requests: Array<[string, () => Promise<Response>]> = [
      ['create a team', () => api(env, deps, alice, 'POST', '/v1/orgs', { name: 'Two', project: { name: 'p' } })],
      ['add a project', () => api(env, deps, alice, 'POST', `/v1/orgs/${org.orgId}/projects`, { name: 'p2' })],
      ['invite', () => invite(env, deps, people.alice, org.orgId, { ...body, githubLogin: 'dave' })],
      ['accept', () => accept(env, deps, people.carol, forCarol.code)],
      ['change a role', () => api(env, deps, alice, 'PATCH', `/v1/orgs/${org.orgId}/members/u-bob`, { orgRole: 'admin' })],
      ['give access', () => api(env, deps, alice, 'PUT', `/v1/orgs/${org.orgId}/members/u-bob/access`, { scope: 'instance', role: 'editor' })],
    ];
    for (const [name, send] of requests) {
      const res = await send();
      expect(res.status, name).toBe(429);
      expect(res.headers.get('Retry-After'), name).toBe('3600');
      expect(await res.json(), name).toEqual({ error: 'rate_limited' });
    }
    expect(await counts(env)).toEqual(before);
    // Another account is not affected, and reads still work.
    expect((await api(env, deps, people.dave.token, 'POST', '/v1/orgs', { name: 'Dave', project: { name: 'p' } })).status).toBe(201);
    expect((await api(env, deps, alice, 'GET', `/v1/orgs/${org.orgId}`)).status).toBe(200);
  });

  it('never refuses taking access away, and allows changes again after 24 hours', async () => {
    const { env, deps, people, org, forCarol, fill } = await atTheLimit();
    const alice = people.alice.token;
    await fill(people.alice, TEAM_CHANGES_PER_DAY);
    const access = `/v1/orgs/${org.orgId}/members/u-bob/access`;
    expect((await api(env, deps, alice, 'PUT', access, { scope: 'instance', role: 'editor' })).status).toBe(429);
    expect((await api(env, deps, alice, 'PUT', access, { scope: 'instance', role: null })).status).toBe(200);
    expect((await api(env, deps, alice, 'DELETE', `/v1/orgs/${org.orgId}/invitations/${forCarol.invitationId}`)).status).toBe(204);
    expect((await api(env, deps, alice, 'DELETE', `/v1/orgs/${org.orgId}/members/u-bob`)).status).toBe(204);
    deps.clock.advance(DAY - 1);
    expect((await api(env, deps, alice, 'POST', `/v1/orgs/${org.orgId}/projects`, { name: 'too early' })).status).toBe(429);
    deps.clock.advance(1);
    expect((await api(env, deps, alice, 'POST', `/v1/orgs/${org.orgId}/projects`, { name: 'next day' })).status).toBe(201);
  });

  it('counts by the index of the actor', async () => {
    const { env } = await setup();
    const plan = (await dbOf(env).prepare("EXPLAIN QUERY PLAN SELECT COUNT(*) FROM org_events WHERE actor_id = 'u' AND at > 1").all<{ detail: string }>()).results;
    expect(plan.map((row) => row.detail).join(' ')).toContain('org_events_actor');
  });
});

describe('teams preserves state on refusal or retry', () => {
  it('repeating an accept, a revoke, a removal and an unchanged access or role change writes nothing more', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    const body = { projectId: project.projectId, orgRole: 'member', access: { scope: 'project', role: 'viewer' } };
    const forBob = await inviteOk(env, deps, people.alice, org.orgId, { ...body, githubLogin: 'bob' });
    const forCarol = await inviteOk(env, deps, people.alice, org.orgId, { ...body, githubLogin: 'carol' });
    const forDave = await inviteOk(env, deps, people.alice, org.orgId, { ...body, githubLogin: 'dave' });
    const repeat = async (send: () => Promise<Response>, status: number, error?: string) => {
      const first = await send();
      expect(first.status).toBeLessThan(300);
      const after = await counts(env);
      const again = await send();
      expect(again.status).toBe(status);
      if (error) expect(await again.json()).toEqual({ error });
      expect(await counts(env)).toEqual(after);
    };

    await repeat(() => accept(env, deps, people.bob, forBob.code), 409, 'invitation_used');
    await repeat(() => api(env, deps, people.alice.token, 'DELETE', `/v1/orgs/${org.orgId}/invitations/${forCarol.invitationId}`), 404, 'invitation_not_found');
    expect((await accept(env, deps, people.dave, forDave.code)).status).toBe(200);
    await repeat(() => api(env, deps, people.alice.token, 'DELETE', `/v1/orgs/${org.orgId}/members/u-dave`), 404, 'member_not_found');
    await repeat(() => api(env, deps, people.alice.token, 'PUT', `/v1/orgs/${org.orgId}/members/u-bob/access`, { scope: 'instance', role: 'editor' }), 200);
    await repeat(() => api(env, deps, people.alice.token, 'PATCH', `/v1/orgs/${org.orgId}/members/u-bob`, { orgRole: 'admin' }), 200);
    await repeat(() => api(env, deps, people.alice.token, 'PUT', `/v1/orgs/${org.orgId}/members/u-bob/access`, { scope: 'instance', role: null }), 200);
  });

  it('refused requests append no event', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    await addMember(env, org.orgId, people.carol, 'member');
    const inv = await inviteOk(env, deps, people.alice, org.orgId, { githubLogin: 'bob', projectId: project.projectId, orgRole: 'member', access: null });
    const before = await eventCount(env);
    expect(await (await accept(env, deps, people.dave, inv.code)).json()).toEqual({ error: 'wrong_account' });
    expect(await (await invite(env, deps, people.carol, org.orgId, { githubLogin: 'dave', projectId: project.projectId, orgRole: 'member', access: null })).json()).toEqual({ error: 'forbidden' });
    expect(await (await api(env, deps, people.carol.token, 'PUT', `/v1/orgs/${org.orgId}/members/u-carol/access`, { scope: 'instance', role: 'owner' })).json()).toEqual({
      error: 'forbidden',
    });
    expect(await (await api(env, deps, people.alice.token, 'PATCH', `/v1/orgs/${org.orgId}/members/u-alice`, { orgRole: 'member' })).json()).toEqual({ error: 'last_owner' });
    expect(await (await api(env, deps, people.alice.token, 'DELETE', `/v1/orgs/${org.orgId}/members/u-alice`)).json()).toEqual({ error: 'last_owner' });
    expect(await eventCount(env)).toBe(before);
  });

  it('A12 lists events newest first with logins, honours limit, refuses a member, and never shows a code', async () => {
    const { env, deps, people } = await setup();
    const { org, project } = await createOrg(env, deps, people.alice);
    const inv = await inviteOk(env, deps, people.alice, org.orgId, { githubLogin: 'bob', projectId: project.projectId, orgRole: 'member', access: null });
    deps.clock.advance(1_000);
    expect((await accept(env, deps, people.bob, inv.code)).status).toBe(200);
    const path = `/v1/orgs/${org.orgId}/events`;

    const all = (await (await api(env, deps, people.alice.token, 'GET', path)).json()) as { events: Array<Record<string, unknown>> };
    expect(all.events.map((e) => e.action)).toEqual(['invitation.accepted', 'invitation.created', 'project.registered', 'org.created']);
    expect(all.events[0]).toEqual({
      eventId: 4,
      at: deps.now(),
      action: 'invitation.accepted',
      actor: { userId: 'u-bob', githubLogin: 'bob' },
      subject: { userId: 'u-bob', githubLogin: 'bob' },
      detail: { invitationId: inv.invitationId, projectId: project.projectId, orgRole: 'member', access: null },
    });
    expect(all.events[2]?.subject).toBeNull();
    expect(JSON.stringify(all)).not.toContain('odi_');
    expect(JSON.stringify((await dbOf(env).prepare('SELECT detail FROM org_events').all()).results)).not.toContain('odi_');

    const two = (await (await api(env, deps, people.alice.token, 'GET', `${path}?limit=2`)).json()) as { events: Array<{ action: string }> };
    expect(two.events.map((e) => e.action)).toEqual(['invitation.accepted', 'invitation.created']);
    for (const bad of ['0', '201', 'ten', '-1']) {
      expect(await (await api(env, deps, people.alice.token, 'GET', `${path}?limit=${bad}`)).json(), bad).toEqual({ error: 'invalid_request', field: 'limit' });
    }
    const member = await api(env, deps, people.bob.token, 'GET', path);
    expect(member.status).toBe(403);
    expect(await member.json()).toEqual({ error: 'forbidden' });

    // A deleted account keeps its id in the history and shows no login.
    await dbOf(env).prepare('UPDATE users SET deleted_at = 1 WHERE user_id = ?').bind('u-bob').run();
    const later = (await (await api(env, deps, people.alice.token, 'GET', `${path}?limit=1`)).json()) as { events: Array<{ actor: unknown }> };
    expect(later.events[0]?.actor).toEqual({ userId: 'u-bob', githubLogin: null });
  });

  it('an account with no org signs out and lists devices with zero rows in every org table', async () => {
    const { env, deps, people } = await setup();
    expect((await api(env, deps, people.dave.token, 'GET', '/v1/me')).status).toBe(200);
    expect((await api(env, deps, people.dave.token, 'GET', '/v1/devices')).status).toBe(200);
    expect((await api(env, deps, people.dave.token, 'DELETE', `/v1/devices/${people.dave.deviceId}`)).status).toBe(204);
    expect(await counts(env)).toEqual({ orgs: 0, org_members: 0, org_projects: 0, org_access: 0, org_invitations: 0, org_events: 0 });
  });
});
