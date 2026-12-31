import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { applyMigrations, createTestD1, dumpAllTables, listTables, MIGRATIONS_DIR } from './helpers/d1.ts';

const TABLES = [
  'admin_sessions',
  'auth_codes',
  'auth_requests',
  'billing_events',
  'billing_unresolved',
  'blocked_accounts',
  'checkouts',
  'connect_codes',
  'deletion_jobs',
  'device_grants',
  'devices',
  'gateway_codes',
  'grants',
  'mcp_hostnames',
  'org_access',
  'org_events',
  'org_invitations',
  'org_members',
  'org_projects',
  'orgs',
  'pending_attempts',
  'rate_limits',
  'sign_in_confirmations',
  'subscriptions',
  'user_sessions',
  'users',
];

function migrated() {
  const db = createTestD1();
  const files = applyMigrations(db);
  return { db, files };
}

async function seedUser(db: ReturnType<typeof createTestD1>, userId: string, githubId: number) {
  await db.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)').bind(userId, githubId, `u${githubId}`, 1).run();
}

function deviceInsert(db: ReturnType<typeof createTestD1>, id: string, user: string, env: string, revokedAt: number | null) {
  return db
    .prepare(
      'INSERT INTO devices (device_id, user_id, token_hash, platform, label, environment_id, created_at, revoked_at, revoked_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .bind(id, user, `hash-${id}`, 'linux-x64', 'Linux device', env, 1, revokedAt, revokedAt === null ? null : 'user')
    .run();
}

describe('account service schema (PAN-4293 account-schema)', () => {
  it('applies the migrations on an empty database', () => {
    const { files } = migrated();
    expect(files).toEqual(['0001_init.sql', '0002_account_page.sql', '0003_device_grant_names.sql', '0004_billing.sql', '0005_device_grant_place.sql', '0006_device_environment_bound.sql', '0007_open_signup.sql', '0008_device_grant_machine.sql', '0009_mcp_hostnames.sql', '0010_device_grant_removal_confirmed.sql', '0011_gateway_codes.sql', '0012_sign_in_confirmation.sql', '0013_orgs.sql', '0014_connect_codes.sql', '0015_device_directory_forgotten.sql', '0016_org_events_actor.sql', '0017_billing_end_and_health.sql']);
  });

  it('0006 keeps every existing device holding its environment, and its index refuses a second active holder', async () => {
    const db = createTestD1();
    const files = readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql')).sort();
    const before = files.filter((f) => f < '0006');
    for (const file of before) db.raw.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
    await seedUser(db, 'u1', 1);
    await deviceInsert(db, 'd-old', 'u1', 'env-a', null);
    db.raw.exec(readFileSync(join(MIGRATIONS_DIR, '0006_device_environment_bound.sql'), 'utf8'));

    expect(await db.prepare('SELECT environment_bound FROM devices WHERE device_id = ?').bind('d-old').first<number>('environment_bound')).toBe(1);
    const insert = (id: string, bound: number, revokedAt: number | null) =>
      db
        .prepare(
          'INSERT INTO devices (device_id, user_id, token_hash, platform, label, environment_id, environment_bound, created_at, revoked_at, revoked_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .bind(id, 'u1', `hash-${id}`, 'linux-x64', 'Linux device', 'env-a', bound, 2, revokedAt, revokedAt === null ? null : 'user')
        .run();
    await expect(insert('d-second-holder', 1, null)).rejects.toThrow(/UNIQUE/);
    await insert('d-unbound', 0, null);
    await insert('d-revoked-holder', 1, 3);
    expect(await db.prepare("SELECT COUNT(*) AS n FROM devices WHERE environment_id = 'env-a'").first<number>('n')).toBe(3);
  });

  it('0007 keeps existing grants and accepts open-signup (PAN-5455)', async () => {
    const db = createTestD1();
    const exec = (file: string) => db.raw.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
    for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql') && f < '0007').sort()) exec(file);
    const before = { github_id: 7, github_login: 'kept', entitlement: 'free', storage_cap_bytes: 1024, note: 'a note', granted_at: 11, expires_at: 99, granted_via: 'admin-add' };
    await db
      .prepare('INSERT INTO grants (github_id, github_login, entitlement, storage_cap_bytes, note, granted_at, expires_at, granted_via) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .bind(before.github_id, before.github_login, before.entitlement, before.storage_cap_bytes, before.note, before.granted_at, before.expires_at, before.granted_via)
      .run();

    exec('0007_open_signup.sql');

    expect(await db.prepare('SELECT * FROM grants WHERE github_id = ?').bind(7).first()).toEqual(before);
    const insert = (id: number, via: string) =>
      db.prepare('INSERT INTO grants (github_id, github_login, entitlement, granted_at, granted_via) VALUES (?, ?, ?, ?, ?)').bind(id, `u${id}`, 'free', 1, via).run();
    await insert(8, 'open-signup');
    await expect(insert(9, 'bogus')).rejects.toThrow(/CHECK constraint failed/);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM grants').first<number>('n')).toBe(2);
  });

  it('0011 keeps auth_requests rows and accepts the mcp-gateway purpose (PAN-6242)', async () => {
    const db = createTestD1();
    const exec = (file: string) => db.raw.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
    for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql') && f < '0011').sort()) exec(file);
    const insert = (hash: string, purpose: string) =>
      db.prepare('INSERT INTO auth_requests (state_hash, purpose, payload, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').bind(hash, purpose, '{"a":1}', 1, 2).run();
    await insert('h-account', 'account');

    exec('0011_gateway_codes.sql');

    expect(await db.prepare('SELECT * FROM auth_requests WHERE state_hash = ?').bind('h-account').first()).toEqual({
      state_hash: 'h-account',
      purpose: 'account',
      payload: '{"a":1}',
      created_at: 1,
      expires_at: 2,
    });
    await insert('h-gateway', 'mcp-gateway');
    await expect(insert('h-other', 'other')).rejects.toThrow(/CHECK constraint failed/);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM auth_requests').first<number>('n')).toBe(2);
  });

  it('0014 keeps auth_requests rows and accepts the connect-install purpose (PAN-6957)', async () => {
    const db = createTestD1();
    const exec = (file: string) => db.raw.exec(readFileSync(join(MIGRATIONS_DIR, file), 'utf8'));
    for (const file of readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql') && f < '0014').sort()) exec(file);
    const insert = (hash: string, purpose: string) =>
      db.prepare('INSERT INTO auth_requests (state_hash, purpose, payload, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').bind(hash, purpose, '{"a":1}', 1, 2).run();
    await insert('h-gateway', 'mcp-gateway');

    exec('0014_connect_codes.sql');

    expect(await db.prepare('SELECT * FROM auth_requests WHERE state_hash = ?').bind('h-gateway').first()).toEqual({
      state_hash: 'h-gateway',
      purpose: 'mcp-gateway',
      payload: '{"a":1}',
      created_at: 1,
      expires_at: 2,
    });
    for (const purpose of ['pkce', 'device', 'admin', 'account', 'connect-install']) await insert(`h-${purpose}`, purpose);
    await expect(insert('h-other', 'other')).rejects.toThrow(/CHECK constraint failed/);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM auth_requests').first<number>('n')).toBe(6);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM connect_codes').first<number>('n')).toBe(0);
  });

  it('device_grants rows inserted without client_name/target_name read both as null (PAN-5071)', async () => {
    const { db } = migrated();
    await db
      .prepare(
        "INSERT INTO device_grants (device_code_hash, user_code_hash, platform, environment_id, status, created_at, expires_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)",
      )
      .bind('dch1', 'uch1', 'linux-x64', '11111111-2222-4333-8444-555555555555', 1, 2)
      .run();
    const row = await db.prepare('SELECT client_name, target_name FROM device_grants WHERE device_code_hash = ?').bind('dch1').first<{ client_name: string | null; target_name: string | null }>();
    expect(row).toEqual({ client_name: null, target_name: null });
  });

  it('0008 adds the machine-pick columns; a row inserted without them reads pick_machine 0 and three nulls (PAN-5800)', async () => {
    const { db } = migrated();
    await db
      .prepare(
        "INSERT INTO device_grants (device_code_hash, user_code_hash, platform, environment_id, status, created_at, expires_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)",
      )
      .bind('dch1', 'uch1', 'linux-x64', '11111111-2222-4333-8444-555555555555', 1, 2)
      .run();
    const row = await db
      .prepare('SELECT pick_machine, target_environment_id, target_label, pick_token_hash FROM device_grants WHERE device_code_hash = ?')
      .bind('dch1')
      .first();
    expect(row).toEqual({ pick_machine: 0, target_environment_id: null, target_label: null, pick_token_hash: null });
  });

  it('0010 adds step_token_hash and removal_confirmed_at; a row inserted without them reads two nulls (PAN-5888)', async () => {
    const { db } = migrated();
    await db
      .prepare(
        "INSERT INTO device_grants (device_code_hash, user_code_hash, platform, environment_id, status, created_at, expires_at) VALUES (?, ?, ?, ?, 'pending', ?, ?)",
      )
      .bind('dch1', 'uch1', 'linux-x64', '11111111-2222-4333-8444-555555555555', 1, 2)
      .run();
    const row = await db.prepare('SELECT step_token_hash, removal_confirmed_at FROM device_grants WHERE device_code_hash = ?').bind('dch1').first();
    expect(row).toEqual({ step_token_hash: null, removal_confirmed_at: null });
  });

  it('creates the twelve account tables, the four billing tables, blocked_accounts (PAN-4294, PAN-5455), mcp_hostnames (PAN-5490), gateway_codes (PAN-6242), sign_in_confirmations (PAN-6231) and the six org tables (PAN-2608)', () => {
    const { db } = migrated();
    expect(listTables(db)).toEqual(TABLES);
  });

  it('0013 org_access refuses an instance row that names a project (PAN-2608)', async () => {
    const { db } = migrated();
    await db.prepare('INSERT INTO orgs (org_id, name, created_by, created_at) VALUES (?, ?, ?, ?)').bind('o1', 'Team', 'u1', 1).run();
    const insert = (scope: string, projectId: string) =>
      db
        .prepare('INSERT INTO org_access (org_id, user_id, scope, project_id, access_role, set_at) VALUES (?, ?, ?, ?, ?, ?)')
        .bind('o1', 'u1', scope, projectId, 'editor', 1)
        .run();
    await expect(insert('instance', 'p1')).rejects.toThrow(/CHECK constraint failed/);
    await expect(insert('project', '')).rejects.toThrow(/CHECK constraint failed/);
    await insert('instance', '');
    await insert('project', 'p1');
    expect(await db.prepare('SELECT COUNT(*) AS n FROM org_access').first<number>('n')).toBe(2);
  });

  it('0013 org_members refuses an access role as an org role (PAN-2608)', async () => {
    const { db } = migrated();
    await db.prepare('INSERT INTO orgs (org_id, name, created_by, created_at) VALUES (?, ?, ?, ?)').bind('o1', 'Team', 'u1', 1).run();
    const insert = (userId: string, role: string) =>
      db.prepare('INSERT INTO org_members (org_id, user_id, org_role, joined_at) VALUES (?, ?, ?, ?)').bind('o1', userId, role, 1).run();
    await expect(insert('u1', 'viewer')).rejects.toThrow(/CHECK constraint failed/);
    await insert('u1', 'owner');
    expect(await db.prepare('SELECT org_role FROM org_members WHERE user_id = ?').bind('u1').first<string>('org_role')).toBe('owner');
  });

  it('0009 allows one active hostname per device but any number of released ones', async () => {
    const { db } = migrated();
    const insert = (label: string, deviceId: string, releasedAt: number | null) =>
      db
        .prepare('INSERT INTO mcp_hostnames (label, user_id, device_id, created_at, released_at) VALUES (?, ?, ?, ?, ?)')
        .bind(label, 'u1', deviceId, 1, releasedAt)
        .run();
    await insert('aaaaaaaaaaaa', 'd1', null);
    await expect(insert('bbbbbbbbbbbb', 'd1', null)).rejects.toThrow(/UNIQUE/);
    await insert('cccccccccccc', 'd2', 5);
    await insert('dddddddddddd', 'd2', null);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM mcp_hostnames').first<number>('n')).toBe(3);
  });

  it('allows only one active device per (user_id, environment_id) but any number of revoked ones', async () => {
    const { db } = migrated();
    await seedUser(db, 'u1', 10);
    const env = '11111111-2222-4333-8444-555555555555';
    await deviceInsert(db, 'd1', 'u1', env, null);
    await expect(deviceInsert(db, 'd2', 'u1', env, null)).rejects.toThrow(/UNIQUE constraint failed/);
    await deviceInsert(db, 'd3', 'u1', env, 1000);
    const count = await db.prepare('SELECT COUNT(*) AS n FROM devices WHERE user_id = ?').bind('u1').first<number>('n');
    expect(count).toBe(2);
  });

  it('devices reference an existing user', async () => {
    const { db } = migrated();
    await expect(deviceInsert(db, 'd1', 'ghost', '11111111-2222-4333-8444-555555555555', null)).rejects.toThrow(/FOREIGN KEY constraint failed/);
  });

  it('grants.granted_via rejects an unknown value and defaults entitlement to tester', async () => {
    const { db } = migrated();
    await expect(
      db.prepare('INSERT INTO grants (github_id, github_login, granted_at, granted_via) VALUES (?, ?, ?, ?)').bind(1, 'a', 1, 'cli').run(),
    ).rejects.toThrow(/CHECK constraint failed/);
    await db.prepare('INSERT INTO grants (github_id, github_login, granted_at, granted_via) VALUES (?, ?, ?, ?)').bind(1, 'a', 1, 'admin-add').run();
    const row = await db.prepare('SELECT entitlement, storage_cap_bytes, expires_at FROM grants WHERE github_id = ?').bind(1).first();
    expect(row).toEqual({ entitlement: 'tester', storage_cap_bytes: null, expires_at: null });
  });

  it('auth_requests accepts the account purpose after the 0002 rebuild and still refuses an unknown one (PAN-4959)', async () => {
    const { db } = migrated();
    const insert = (hash: string, purpose: string) =>
      db.prepare('INSERT INTO auth_requests (state_hash, purpose, payload, created_at, expires_at) VALUES (?, ?, ?, ?, ?)').bind(hash, purpose, '{}', 1, 2).run();
    await insert('h-account', 'account');
    await expect(insert('h-bogus', 'bogus')).rejects.toThrow(/CHECK constraint failed/);
    expect((await db.prepare('SELECT purpose FROM auth_requests').all()).results).toEqual([{ purpose: 'account' }]);
  });

  it('a failing statement inside batch rolls back the earlier ones', async () => {
    const { db } = migrated();
    await expect(
      db.batch([
        db.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)').bind('u1', 1, 'a', 1),
        db.prepare('INSERT INTO pending_attempts (github_id, github_login, first_seen_at, last_seen_at, last_flow) VALUES (?, ?, ?, ?, ?)').bind(1, 'a', 1, 1, 'ssh'),
      ]),
    ).rejects.toThrow(/CHECK constraint failed/);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM users').first<number>('n')).toBe(0);

    const results = await db.batch([
      db.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)').bind('u1', 1, 'a', 1),
      db.prepare('UPDATE users SET github_login = ? WHERE user_id = ?').bind('b', 'u1'),
    ]);
    expect(results).toHaveLength(2);
    expect(results[1]?.meta.changes).toBe(1);
    expect(await db.prepare('SELECT github_login FROM users WHERE user_id = ?').bind('u1').first<string>('github_login')).toBe('b');
  });

  it('RETURNING works through the shim for INSERT and DELETE', async () => {
    const { db } = migrated();
    const inserted = await db
      .prepare('INSERT INTO auth_requests (state_hash, purpose, payload, created_at, expires_at) VALUES (?, ?, ?, ?, ?) RETURNING state_hash, purpose')
      .bind('h1', 'pkce', '{}', 1, 2)
      .all();
    expect(inserted.results).toEqual([{ state_hash: 'h1', purpose: 'pkce' }]);

    const deleted = await db.prepare('DELETE FROM auth_requests WHERE state_hash = ? RETURNING *').bind('h1').first();
    expect(deleted).toMatchObject({ state_hash: 'h1', purpose: 'pkce', payload: '{}' });
    expect(await db.prepare('DELETE FROM auth_requests WHERE state_hash = ? RETURNING *').bind('h1').first()).toBeNull();
  });

  it('first() returns null for a missing row or column and run() reports changes', async () => {
    const { db } = migrated();
    expect(await db.prepare('SELECT * FROM users WHERE user_id = ?').bind('nope').first()).toBeNull();
    const run = await db.prepare('INSERT INTO rate_limits (bucket, client_hash, window_start, count) VALUES (?, ?, ?, ?)').bind('token', 'c', 1, 1).run();
    expect(run.success).toBe(true);
    expect(run.meta.changes).toBe(1);
    expect(await db.prepare('SELECT count FROM rate_limits WHERE bucket = ?').bind('token').first<number>('count')).toBe(1);
    expect(await db.prepare('SELECT count FROM rate_limits WHERE bucket = ?').bind('token').first('missing_column')).toBeNull();
    expect(await db.prepare('SELECT ? AS n').bind(5 * 1024 ** 3).first<number>('n')).toBe(5368709120);
  });

  it('dumpAllTables covers every table', () => {
    const { db } = migrated();
    const dump = JSON.parse(dumpAllTables(db)) as Record<string, unknown[]>;
    expect(Object.keys(dump).sort()).toEqual(TABLES);
  });
});
