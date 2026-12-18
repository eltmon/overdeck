/**
 * Account deletion takes the account out of every org (PRD PAN-2608 D-8, AC-5): no live org is left without
 * an owner, an org left empty is dissolved, and invitations addressed to the account are revoked.
 */
import { describe, expect, it } from 'vitest';
import { requestDeletion } from '../../../../services/account/src/deletion.ts';
import { mintDevice } from '../../../../services/account/src/devices.ts';
import type { Env } from '../../../../services/account/src/env.ts';
import { createOrg } from '../../../../services/account/src/factory-teams.ts';
import { addGrant } from '../../../../services/account/src/grants.ts';
import { makeAccountClient } from './helpers/account.ts';
import { call, dbOf, fakeCtx, makeDeps, makeEnv, makeRc } from './helpers/harness.ts';

const ENV_A = '11111111-2222-4333-8444-555555555555';
const LOGINS = ['alice', 'bob', 'carol', 'dave'] as const;

async function setup() {
  const env = makeEnv();
  const deps = makeDeps({ now: Date.UTC(2026, 11, 1, 12) });
  const rc = makeRc({ env, deps });
  const tokens: Record<string, string> = {};
  for (const [i, login] of LOGINS.entries()) {
    await env.DB.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)').bind(`u-${login}`, 100 + i, login, deps.now()).run();
    await addGrant(rc, 100 + i, login, {}, 'admin-add');
    tokens[login] = (await mintDevice(rc, `u-${login}`, 'linux-x64', ENV_A)).token;
  }
  const { org, project } = await createOrg(rc, { userId: 'u-alice' }, { name: 'Platform', project: { name: 'overdeck', repo: null } });
  return { env, deps, rc, tokens, orgId: org.org_id, projectId: project.project_id };
}

async function addMember(env: Env, orgId: string, userId: string, orgRole: string, joinedAt: number) {
  await dbOf(env).prepare('INSERT INTO org_members (org_id, user_id, org_role, joined_at) VALUES (?, ?, ?, ?)').bind(orgId, userId, orgRole, joinedAt).run();
}

async function roles(env: Env, orgId: string) {
  return (await dbOf(env).prepare('SELECT user_id, org_role FROM org_members WHERE org_id = ? ORDER BY user_id').bind(orgId).all()).results;
}

async function events(env: Env, action: string) {
  return (await dbOf(env).prepare('SELECT org_id, actor_id, subject_id, detail FROM org_events WHERE action = ? ORDER BY event_id').bind(action).all()).results;
}

describe('account deletion leaves every org with an owner (PAN-2608 D-8)', () => {
  it('deleting the only owner promotes the earliest-joined admin with one owner.promoted event', async () => {
    const { env, rc, orgId } = await setup();
    await addMember(env, orgId, 'u-carol', 'member', 1);
    await addMember(env, orgId, 'u-dave', 'admin', 3);
    await addMember(env, orgId, 'u-bob', 'admin', 2);
    await dbOf(env).prepare("INSERT INTO org_access (org_id, user_id, scope, project_id, access_role, set_at) VALUES (?, 'u-carol', 'instance', '', 'viewer', 1)").bind(orgId).run();

    await requestDeletion(rc, 'u-alice');

    expect(await roles(env, orgId)).toEqual([
      { user_id: 'u-bob', org_role: 'owner' },
      { user_id: 'u-carol', org_role: 'member' },
      { user_id: 'u-dave', org_role: 'admin' },
    ]);
    expect(await events(env, 'owner.promoted')).toEqual([{ org_id: orgId, actor_id: 'u-alice', subject_id: 'u-bob', detail: JSON.stringify({ reason: 'account_deleted' }) }]);
    expect(await events(env, 'member.left')).toEqual([
      { org_id: orgId, actor_id: 'u-alice', subject_id: 'u-alice', detail: JSON.stringify({ orgRole: 'owner', reason: 'account_deleted' }) },
    ]);
    // The deleted owner's access rows go; the others stay.
    expect((await dbOf(env).prepare('SELECT user_id FROM org_access').all()).results).toEqual([{ user_id: 'u-carol' }]);

    // A retried deletion changes nothing more.
    const before = (await dbOf(env).prepare('SELECT COUNT(*) AS n FROM org_events').first<number>('n')) ?? -1;
    await requestDeletion(rc, 'u-alice');
    expect(await dbOf(env).prepare('SELECT COUNT(*) AS n FROM org_events').first<number>('n')).toBe(before);
    expect(await roles(env, orgId)).toHaveLength(3);
  });

  it('with no admin, the earliest-joined member becomes owner; a non-owner leaving promotes nobody', async () => {
    const { env, rc, orgId } = await setup();
    await addMember(env, orgId, 'u-carol', 'member', 5);
    await addMember(env, orgId, 'u-bob', 'member', 4);
    await requestDeletion(rc, 'u-alice');
    expect(await roles(env, orgId)).toEqual([
      { user_id: 'u-bob', org_role: 'owner' },
      { user_id: 'u-carol', org_role: 'member' },
    ]);
    await requestDeletion(rc, 'u-carol');
    expect(await roles(env, orgId)).toEqual([{ user_id: 'u-bob', org_role: 'owner' }]);
    expect(await events(env, 'owner.promoted')).toHaveLength(1);
  });

  it('deleting the only member dissolves the org, and its membership route then answers 404 org_not_found', async () => {
    const { env, deps, rc, tokens, orgId, projectId } = await setup();
    await requestDeletion(rc, 'u-alice');
    expect(await dbOf(env).prepare('SELECT dissolved_at FROM orgs WHERE org_id = ?').bind(orgId).first('dissolved_at')).toBe(deps.now());
    expect(await events(env, 'owner.promoted')).toEqual([]);
    const res = await call('GET', `/v1/orgs/${orgId}/membership?project=${projectId}`, { env, deps, headers: { Authorization: `Bearer ${tokens.bob}` } });
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: 'org_not_found' });
  });

  it('revokes pending invitations addressed to the deleted account and keeps accepted ones', async () => {
    const { env, deps, rc, orgId, projectId } = await setup();
    const insert = (id: string, acceptedAt: number | null) =>
      dbOf(env)
        .prepare(
          'INSERT INTO org_invitations (invitation_id, code_hash, org_id, project_id, invitee_github_id, org_role, created_by, created_at, expires_at, accepted_at) VALUES (?, ?, ?, ?, 101, ?, ?, ?, ?, ?)',
        )
        .bind(id, `hash-${id}`, orgId, projectId, 'member', 'u-alice', deps.now(), deps.now() + 604_800_000, acceptedAt)
        .run();
    await insert('inv-pending', null);
    await insert('inv-accepted', deps.now());
    await requestDeletion(rc, 'u-bob');
    const rows = (await dbOf(env).prepare('SELECT invitation_id, revoked_at FROM org_invitations ORDER BY invitation_id').all()).results;
    expect(rows).toEqual([
      { invitation_id: 'inv-accepted', revoked_at: null },
      { invitation_id: 'inv-pending', revoked_at: deps.now() },
    ]);
    expect(await events(env, 'invitation.revoked')).toEqual([
      { org_id: orgId, actor_id: 'u-bob', subject_id: null, detail: JSON.stringify({ invitationId: 'inv-pending', reason: 'account_deleted' }) },
    ]);
  });

  it('the account page’s delete confirmation reaches the org cleanup', async () => {
    const { env, deps, orgId } = await setup();
    await addMember(env, orgId, 'u-bob', 'admin', 2);
    const client = await makeAccountClient(env, deps, 'u-alice', { githubId: 100, login: 'alice' });
    const res = await client.post('/account/delete/confirm', { confirm: 'alice' }, { ctx: fakeCtx() });
    expect(res.status).toBe(200);
    expect(await roles(env, orgId)).toEqual([{ user_id: 'u-bob', org_role: 'owner' }]);
  });
});
