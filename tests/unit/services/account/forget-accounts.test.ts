/**
 * A deleted account leaves no id in the rows that stay (PAN-7698): team rows, invitations and relay host names.
 */
import { describe, expect, it } from 'vitest';
import { requestDeletion, runDeletionJob } from '../../../../services/account/src/deletion.ts';
import { mintDevice } from '../../../../services/account/src/devices.ts';
import type { Env } from '../../../../services/account/src/env.ts';
import { acceptInvitation, createInvitation, createOrg } from '../../../../services/account/src/factory-teams.ts';
import { DELETED_ACCOUNT_ID } from '../../../../services/account/src/forget-accounts.ts';
import { addGrant, revokeGrant } from '../../../../services/account/src/grants.ts';
import { runMaintenance } from '../../../../services/account/src/maintenance.ts';
import { claimHostname } from '../../../../services/account/src/mcp-hostnames.ts';
import { dumpAllTables } from './helpers/d1.ts';
import { call, dbOf, makeDeps, makeEnv, makeRc } from './helpers/harness.ts';

const ENV_A = '11111111-2222-4333-8444-555555555555';
const ENV_B = '66666666-7777-4888-9999-aaaaaaaaaaaa';
const ORG_TABLES = ['orgs', 'org_members', 'org_projects', 'org_access', 'org_invitations', 'org_events'] as const;

/** Ids distinctive enough to search for in a dump of every table. */
const ALICE = { userId: 'u-alice', githubId: 9_900_101, login: 'alice' };
const BOB = { userId: 'u-bob', githubId: 9_900_202, login: 'bob' };
const CAROL = { userId: 'u-carol', githubId: 9_900_303, login: 'carol' };
const DAVE = { userId: 'u-dave', githubId: 9_900_404, login: 'dave' };

type Person = typeof ALICE;

/**
 * Alice has two devices with relay host names. Her team `shared` has Bob as a second member and a pending
 * invitation for Carol; her team `solo` has nobody else. In Dave's teams she accepted one invitation and has
 * another one open.
 */
async function setup() {
  const env = makeEnv();
  const deps = makeDeps({ now: Date.UTC(2026, 11, 1, 12) });
  const rc = makeRc({ env, deps });
  const db = dbOf(env);
  for (const p of [ALICE, BOB, CAROL, DAVE]) {
    await db.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)').bind(p.userId, p.githubId, p.login, deps.now()).run();
    await addGrant(rc, p.githubId, p.login, {}, 'admin-add');
  }
  async function device(person: Person, environment: string) {
    const minted = await mintDevice(rc, person.userId, 'linux-x64', environment);
    if (!minted.ok) throw new Error(`mintDevice failed: ${minted.error}`);
    const claimed = await claimHostname(rc, person.userId, minted.deviceId);
    if (!claimed.ok) throw new Error('claim failed');
    return { ...minted, label: claimed.hostname.label };
  }
  const alice = await device(ALICE, ENV_A);
  const alice2 = await device(ALICE, ENV_B);
  const bob = await device(BOB, ENV_A);
  const carol = await device(CAROL, ENV_A);

  async function team(owner: Person, name: string) {
    const { org, project } = await createOrg(rc, owner, { name, project: { name, repo: null } });
    return { orgId: org.org_id, projectId: project.project_id };
  }
  async function invite(owner: Person, to: { orgId: string; projectId: string }, invitee: Person) {
    const made = await createInvitation(rc, owner, to.orgId, { projectId: to.projectId, invitee, orgRole: 'member', access: null });
    if (!made) throw new Error('invitation not created');
    return made.code;
  }
  async function join(person: Person, code: string) {
    expect(await acceptInvitation(rc, person, code)).toMatchObject({ ok: true });
  }

  const shared = await team(ALICE, 'shared');
  await join(BOB, await invite(ALICE, shared, BOB));
  const carolCode = await invite(ALICE, shared, CAROL);
  const solo = await team(ALICE, 'solo');
  await invite(ALICE, solo, DAVE);
  const joined = await team(DAVE, 'joined');
  await join(ALICE, await invite(DAVE, joined, ALICE));
  const open = await team(DAVE, 'open');
  await invite(DAVE, open, ALICE);

  return { env, deps, rc, db, alice, alice2, bob, carol, shared, solo, joined, open, carolCode };
}

async function deleteAlice(rc: Parameters<typeof requestDeletion>[0]) {
  await requestDeletion(rc, ALICE.userId);
  return runDeletionJob(rc, ALICE.userId);
}

/** The tables whose dump holds `needle`. */
function tablesHolding(env: Env, needle: string): string[] {
  const dump = JSON.parse(dumpAllTables(dbOf(env))) as Record<string, unknown[]>;
  return Object.entries(dump)
    .filter(([, rows]) => JSON.stringify(rows).includes(needle))
    .map(([table]) => table);
}

async function rowsOfOrg(env: Env, orgId: string): Promise<number> {
  let n = 0;
  for (const table of ORG_TABLES) n += (await dbOf(env).prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE org_id = ?`).bind(orgId).first<number>('n')) ?? 0;
  return n;
}

describe('a deleted account is forgotten in every row that stays (PAN-7698)', () => {
  it('a deleted account leaves no id in team rows, invitations or host names', async () => {
    const { env, deps, rc, db, alice, alice2 } = await setup();
    const later = deps.now() + 600_000;
    await db.batch([
      db.prepare("INSERT INTO auth_codes (code_hash, user_id, code_challenge, redirect_uri, platform, environment_id, expires_at) VALUES ('c', ?, 'x', 'r', 'linux-x64', ?, ?)").bind(ALICE.userId, ENV_A, later),
      db.prepare("INSERT INTO device_grants (device_code_hash, user_code_hash, platform, environment_id, status, user_id, created_at, expires_at) VALUES ('d', 'u', 'linux-x64', ?, 'approved', ?, 0, ?)").bind(ENV_A, ALICE.userId, later),
      db.prepare("INSERT INTO sign_in_confirmations (confirm_token_hash, user_id, redirect_uri, client_state, code_challenge, platform, environment_id, created_at, expires_at) VALUES ('s', ?, 'r', 's', 'c', 'linux-x64', ?, 0, ?)").bind(ALICE.userId, ENV_A, later),
    ]);
    expect(tablesHolding(env, ALICE.userId)).toContain('org_events');

    expect(await deleteAlice(rc)).toMatchObject({ completed_at: deps.now() });

    expect(tablesHolding(env, ALICE.userId)).toEqual(['deletion_jobs']);
    expect(tablesHolding(env, alice.deviceId)).toEqual([]);
    expect(tablesHolding(env, alice2.deviceId)).toEqual([]);
    expect(tablesHolding(env, String(ALICE.githubId))).toEqual([]);
    expect((await db.prepare('SELECT released_at, user_id, device_id FROM mcp_hostnames WHERE label = ?').bind(alice.label).all()).results).toEqual([
      { released_at: deps.now(), user_id: DELETED_ACCOUNT_ID, device_id: DELETED_ACCOUNT_ID },
    ]);
  });

  it('the team, its history and its pending invitation go on for the other members', async () => {
    const { env, deps, rc, bob, carol, shared, carolCode } = await setup();
    const history = async () => {
      const res = await call('GET', `/v1/orgs/${shared.orgId}/events`, { env, deps, headers: { Authorization: `Bearer ${bob.token}` } });
      expect(res.status).toBe(200);
      return ((await res.json()) as { events: Array<{ eventId: number; action: string; actor: { userId: string; githubLogin: string | null }; subject: { userId: string; githubLogin: string | null } | null }> }).events;
    };
    await deleteAlice(rc);

    const events = await history();
    // Seven events before the deletion (created, registered, two invited, one accepted), plus member.left and owner.promoted.
    expect(events.map((e) => e.action).sort()).toEqual(
      ['org.created', 'project.registered', 'invitation.created', 'invitation.accepted', 'invitation.created', 'member.left', 'owner.promoted'].sort(),
    );
    expect(events.find((e) => e.action === 'org.created')).toMatchObject({
      actor: { userId: DELETED_ACCOUNT_ID, githubLogin: null },
      subject: { userId: DELETED_ACCOUNT_ID, githubLogin: null },
    });
    expect(events.find((e) => e.action === 'owner.promoted')).toMatchObject({ actor: { userId: DELETED_ACCOUNT_ID, githubLogin: null }, subject: { userId: BOB.userId, githubLogin: 'bob' } });

    const accepted = await call('POST', '/v1/invitations/accept', {
      env,
      deps,
      headers: { Authorization: `Bearer ${carol.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: carolCode }),
    });
    expect(accepted.status).toBe(200);
    expect((await dbOf(env).prepare('SELECT user_id, org_role FROM org_members WHERE org_id = ? ORDER BY user_id').bind(shared.orgId).all()).results).toEqual([
      { user_id: BOB.userId, org_role: 'owner' },
      { user_id: CAROL.userId, org_role: 'member' },
    ]);
  });

  it('a team left empty is deleted with its projects and history', async () => {
    const { env, rc, shared, solo, joined } = await setup();
    expect(await rowsOfOrg(env, solo.orgId)).toBeGreaterThan(0);
    await deleteAlice(rc);
    expect(await rowsOfOrg(env, solo.orgId)).toBe(0);
    expect(await rowsOfOrg(env, shared.orgId)).toBeGreaterThan(0);
    expect(await rowsOfOrg(env, joined.orgId)).toBeGreaterThan(0);
  });

  it('a released label is not allocated again', async () => {
    const { rc, alice } = await setup();
    await deleteAlice(rc);
    const minted = await mintDevice(rc, BOB.userId, 'linux-x64', ENV_B);
    if (!minted.ok) throw new Error('mint failed');
    const labels = [alice.label, 'abcdefgh2345'];
    const claimed = await claimHostname(rc, BOB.userId, minted.deviceId, () => labels.shift() ?? 'zzzzzzzzzzzz');
    expect(claimed).toMatchObject({ ok: true, created: true, hostname: { label: 'abcdefgh2345' } });
  });

  it('a block survives the deletion', async () => {
    const { env, rc } = await setup();
    expect(await revokeGrant(rc, ALICE.githubId)).toBe(true);
    await deleteAlice(rc);
    expect((await dbOf(env).prepare('SELECT github_id, github_login FROM blocked_accounts').all()).results).toEqual([{ github_id: ALICE.githubId, github_login: 'alice' }]);
  });

  it('rows of accounts deleted before the change are cleaned by one maintenance run, and rows of live accounts stay the same', async () => {
    const { env, deps, db } = await setup();
    const liveRows = () => dumpAllTables(db);
    const before = liveRows();
    // What a deletion left before PAN-7698: the users row is gone, the other rows still name it.
    const gone = { userId: 'u-gone', githubId: 9_900_909, deviceId: 'device-gone' };
    await db.batch([
      db.prepare("INSERT INTO orgs (org_id, name, created_by, created_at) VALUES ('org-old', 'Old', ?, 1)").bind(gone.userId),
      db.prepare("INSERT INTO org_members (org_id, user_id, org_role, joined_at) VALUES ('org-old', ?, 'owner', 1)").bind(BOB.userId),
      db.prepare("INSERT INTO org_projects (project_id, org_id, name, registered_by, registered_at) VALUES ('p-old', 'org-old', 'old', ?, 1)").bind(gone.userId),
      db
        .prepare("INSERT INTO org_invitations (invitation_id, code_hash, org_id, project_id, invitee_github_id, org_role, created_by, created_at, expires_at, accepted_at, accepted_by) VALUES ('i-old', 'h-old', 'org-old', 'p-old', ?, 'member', ?, 1, 2, 1, ?)")
        .bind(gone.githubId, BOB.userId, gone.userId),
      db.prepare("INSERT INTO org_events (org_id, at, actor_id, action, subject_id) VALUES ('org-old', 1, ?, 'org.created', NULL)").bind(gone.userId),
      db.prepare("INSERT INTO mcp_hostnames (label, user_id, device_id, created_at, released_at) VALUES ('oldlabel2345', ?, ?, 1, 5)").bind(gone.userId, gone.deviceId),
    ]);

    await runMaintenance(env, deps);

    expect(tablesHolding(env, gone.userId)).toEqual([]);
    expect(tablesHolding(env, gone.deviceId)).toEqual([]);
    expect(tablesHolding(env, String(gone.githubId))).toEqual([]);
    expect((await db.prepare("SELECT released_at FROM mcp_hostnames WHERE label = 'oldlabel2345'").all()).results).toEqual([{ released_at: 5 }]);
    expect((await db.prepare("SELECT actor_id, subject_id FROM org_events WHERE org_id = 'org-old'").all()).results).toEqual([{ actor_id: DELETED_ACCOUNT_ID, subject_id: null }]);

    // Without the old team and host name, every table is as it was.
    await db.batch([
      db.prepare("DELETE FROM org_members WHERE org_id = 'org-old'"),
      db.prepare("DELETE FROM org_projects WHERE org_id = 'org-old'"),
      db.prepare("DELETE FROM org_events WHERE org_id = 'org-old'"),
      db.prepare("DELETE FROM orgs WHERE org_id = 'org-old'"),
      db.prepare("DELETE FROM mcp_hostnames WHERE label = 'oldlabel2345'"),
    ]);
    expect(liveRows()).toBe(before);
  });
});
