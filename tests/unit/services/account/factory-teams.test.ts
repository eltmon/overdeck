/**
 * Organizations: durable membership, access roles and invitations (PRD PAN-2608 AC-1, AC-2).
 * Drives handle() through the account harness; time comes from the injected clock.
 */
import { describe, expect, it } from 'vitest';
import { mintDevice } from '../../../../services/account/src/devices.ts';
import type { Env } from '../../../../services/account/src/env.ts';
import { addGrant } from '../../../../services/account/src/grants.ts';
import { call, dbOf, makeDeps, makeEnv, makeRc, type TestDeps } from './helpers/harness.ts';

const ENV_A = '11111111-2222-4333-8444-555555555555';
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
