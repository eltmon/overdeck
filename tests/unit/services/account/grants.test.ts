import { describe, expect, it } from 'vitest';
import { DEFAULT_STORAGE_CAP_BYTES, FREE_PLAN_MAX_MACHINES, FREE_STORAGE_CAP_BYTES, entitlementFor, quotaDecision } from '../../../../services/account/src/entitlement.ts';
import {
  addGrant,
  blockAccount,
  getActiveGrant,
  getPendingAttempt,
  isAllowed,
  isBlocked,
  listBlockedAccounts,
  listGrantsWithDeviceStats,
  listPendingAttempts,
  recordPendingAttempt,
  revokeGrant,
  unblockAccount,
} from '../../../../services/account/src/grants.ts';
import { seedSubscription } from './helpers/billing.ts';
import { dbOf, makeDeps, makeEnv, makeRc, TEST_OWNER_GITHUB_ID } from './helpers/harness.ts';

const HOUR = 3_600_000;

function setup(now = Date.UTC(2026, 9, 1)) {
  const env = makeEnv();
  const deps = makeDeps({ now });
  const rc = makeRc({ env, deps });
  return { env, deps, rc, db: dbOf(env) };
}

async function seedUser(rc: ReturnType<typeof makeRc>, userId: string, githubId: number) {
  await rc.env.DB.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)')
    .bind(userId, githubId, `user${githubId}`, rc.deps.now())
    .run();
}

async function seedDevice(rc: ReturnType<typeof makeRc>, deviceId: string, userId: string, lastUsedAt: number | null = null) {
  await rc.env.DB.prepare(
    'INSERT INTO devices (device_id, user_id, token_hash, platform, label, environment_id, created_at, last_used_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  )
    .bind(deviceId, userId, `hash-${deviceId}`, 'linux-x64', 'Linux device', `env-${deviceId}`, rc.deps.now(), lastUsedAt)
    .run();
}

describe('allowlist (PAN-4293 account-grants)', () => {
  it('the owner is allowed with no grant row', async () => {
    const { rc } = setup();
    expect(await isAllowed(rc, TEST_OWNER_GITHUB_ID)).toBe(true);
    expect(await getActiveGrant(rc, TEST_OWNER_GITHUB_ID)).toBeNull();
  });

  it('the owner bypass is off when OWNER_GITHUB_ID is unset', async () => {
    const env = makeEnv({ OWNER_GITHUB_ID: undefined });
    const rc = makeRc({ env });
    expect(rc.config.ownerGithubId).toBeNull();
    expect(await isAllowed(rc, TEST_OWNER_GITHUB_ID)).toBe(false);
  });

  it('an unexpired grant is allowed; an expired grant and an unknown id are not', async () => {
    const { rc, deps } = setup();
    await addGrant(rc, 100, 'alice', { expiresAt: deps.now() + HOUR }, 'admin-add');
    await addGrant(rc, 200, 'bob', { expiresAt: deps.now() - 1 }, 'admin-add');
    expect(await isAllowed(rc, 100)).toBe(true);
    expect(await isAllowed(rc, 200)).toBe(false);
    expect(await isAllowed(rc, 300)).toBe(false);

    deps.clock.advance(2 * HOUR);
    expect(await isAllowed(rc, 100)).toBe(false);
  });

  it('a subscriber without a grant is allowed until its row is revoked (PAN-4294 FR-7)', async () => {
    const { rc, deps } = setup();
    await rc.env.DB.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)').bind('u-sub', 400, 'sub', 1).run();
    expect(await isAllowed(rc, 400)).toBe(false);
    await seedSubscription(rc.env, { subscriptionId: 'sub_1', userId: 'u-sub', status: 'expired', paidThrough: deps.now() - HOUR });
    expect(await isAllowed(rc, 400)).toBe(true);
    await rc.env.DB.prepare('UPDATE subscriptions SET revoked_at = ? WHERE subscription_id = ?').bind(deps.now(), 'sub_1').run();
    expect(await isAllowed(rc, 400)).toBe(false);
  });

  it('a grant without expiry never expires', async () => {
    const { rc, deps } = setup();
    await addGrant(rc, 100, 'alice', {}, 'admin-allow-pending');
    deps.clock.advance(365 * 24 * HOUR);
    const grant = await getActiveGrant(rc, 100);
    expect(grant).toMatchObject({ github_id: 100, github_login: 'alice', entitlement: 'tester', expires_at: null, storage_cap_bytes: null, note: null, granted_via: 'admin-allow-pending' });
  });

  it('addGrant is an upsert that refreshes note, expiry, cap and login and drops the pending row', async () => {
    const { rc, deps } = setup();
    await recordPendingAttempt(rc, 100, 'alice', 'pkce');
    const first = await addGrant(rc, 100, 'alice', { note: 'beta', storageCapBytes: 2 * 1024 ** 3 }, 'admin-add');
    expect(first).toMatchObject({ note: 'beta', storage_cap_bytes: 2147483648, expires_at: null });
    expect(await getPendingAttempt(rc, 100)).toBeNull();

    deps.clock.advance(HOUR);
    const second = await addGrant(rc, 100, 'alice-renamed', { note: 'extended', expiresAt: deps.now() + HOUR, storageCapBytes: null }, 'admin-add');
    expect(second).toMatchObject({ github_login: 'alice-renamed', note: 'extended', storage_cap_bytes: null, expires_at: deps.now() + HOUR, granted_at: deps.now() });
    expect((await listGrantsWithDeviceStats(rc)).length).toBe(1);
  });

  it('two attempts for one id leave one row with attempts = 2 and the latest flow', async () => {
    const { rc, deps } = setup();
    await recordPendingAttempt(rc, 500, 'carol', 'pkce');
    deps.clock.advance(HOUR);
    await recordPendingAttempt(rc, 500, 'carol2', 'device');
    const rows = await listPendingAttempts(rc);
    expect(rows).toEqual([
      { github_id: 500, github_login: 'carol2', first_seen_at: deps.now() - HOUR, last_seen_at: deps.now(), attempts: 2, last_flow: 'device' },
    ]);
  });

  it('revokeGrant removes the grant and revokes only that account’s active devices with revoked_by = operator', async () => {
    const { rc, db } = setup();
    await addGrant(rc, 100, 'alice', {}, 'admin-add');
    await addGrant(rc, 200, 'bob', {}, 'admin-add');
    await seedUser(rc, 'u-alice', 100);
    await seedUser(rc, 'u-bob', 200);
    await seedDevice(rc, 'a1', 'u-alice');
    await seedDevice(rc, 'a2', 'u-alice');
    await seedDevice(rc, 'b1', 'u-bob');
    await db.prepare("UPDATE devices SET revoked_at = 1, revoked_by = 'user' WHERE device_id = 'a2'").run();

    expect(await revokeGrant(rc, 100)).toBe(true);
    expect(await isAllowed(rc, 100)).toBe(false);
    expect(await isAllowed(rc, 200)).toBe(true);

    const devices = (await db.prepare('SELECT device_id, revoked_at, revoked_by FROM devices ORDER BY device_id').all()).results;
    expect(devices).toEqual([
      { device_id: 'a1', revoked_at: rc.deps.now(), revoked_by: 'operator' },
      { device_id: 'a2', revoked_at: 1, revoked_by: 'user' },
      { device_id: 'b1', revoked_at: null, revoked_by: null },
    ]);
    expect(await db.prepare('SELECT COUNT(*) AS n FROM users').first<number>('n')).toBe(2);
    expect(await revokeGrant(rc, 100)).toBe(false);
  });

  it('listGrantsWithDeviceStats orders newest first with active device count and last activity', async () => {
    const { rc, deps } = setup();
    await addGrant(rc, 100, 'alice', {}, 'admin-add');
    deps.clock.advance(HOUR);
    await addGrant(rc, 200, 'bob', {}, 'admin-add');
    await seedUser(rc, 'u-alice', 100);
    await seedDevice(rc, 'a1', 'u-alice', 5_000);
    await seedDevice(rc, 'a2', 'u-alice', 9_000);
    await seedDevice(rc, 'a3', 'u-alice', 50_000);
    await rc.env.DB.prepare("UPDATE devices SET revoked_at = 1, revoked_by = 'user' WHERE device_id = 'a3'").run();

    const rows = await listGrantsWithDeviceStats(rc);
    expect(rows.map((r) => r.github_id)).toEqual([200, 100]);
    expect(rows[1]).toMatchObject({ active_devices: 2, last_seen_at: 9_000 });
    expect(rows[0]).toMatchObject({ active_devices: 0, last_seen_at: null });
  });
});

describe('blocks (PAN-5455)', () => {
  const blockRows = (db: ReturnType<typeof setup>['db']) => db.prepare('SELECT * FROM blocked_accounts ORDER BY github_id').all().then((r) => r.results);

  it('revokeGrant writes a block row with the grant login, and isBlocked is true', async () => {
    const { rc, db } = setup();
    await addGrant(rc, 100, 'alice', {}, 'admin-add');
    expect(await isBlocked(rc, 100)).toBe(false);
    expect(await revokeGrant(rc, 100)).toBe(true);
    expect(await isBlocked(rc, 100)).toBe(true);
    expect(await blockRows(db)).toEqual([{ github_id: 100, github_login: 'alice', blocked_at: rc.deps.now() }]);
  });

  it('revokeGrant with no grant falls back to the users login, then to the id', async () => {
    const { rc, db } = setup();
    await seedUser(rc, 'u-bob', 200);
    expect(await revokeGrant(rc, 200)).toBe(false);
    expect(await revokeGrant(rc, 300)).toBe(false);
    expect((await blockRows(db)).map((r) => (r as { github_login: string }).github_login)).toEqual(['user200', '300']);
  });

  it('revoking twice keeps the first blocked_at', async () => {
    const { rc, deps, db } = setup();
    await addGrant(rc, 100, 'alice', {}, 'admin-add');
    const first = deps.now();
    await revokeGrant(rc, 100);
    deps.clock.advance(HOUR);
    await revokeGrant(rc, 100);
    expect(await blockRows(db)).toEqual([{ github_id: 100, github_login: 'alice', blocked_at: first }]);
  });

  it('blockAccount on an id with no grant returns false and still writes the block, dropping a pending attempt', async () => {
    const { rc, db } = setup();
    await recordPendingAttempt(rc, 400, 'dave', 'pkce');
    expect(await blockAccount(rc, 400, 'dave')).toBe(false);
    expect(await isBlocked(rc, 400)).toBe(true);
    expect(await getPendingAttempt(rc, 400)).toBeNull();
    expect(await db.prepare('SELECT COUNT(*) AS n FROM grants').first<number>('n')).toBe(0);
  });

  it('addGrant deletes the block row', async () => {
    const { rc } = setup();
    await blockAccount(rc, 100, 'alice');
    await addGrant(rc, 100, 'alice', {}, 'admin-add');
    expect(await isBlocked(rc, 100)).toBe(false);
    expect(await isAllowed(rc, 100)).toBe(true);
  });

  it('unblockAccount returns true once, then false, and grants nothing', async () => {
    const { rc } = setup();
    await addGrant(rc, 100, 'alice', {}, 'admin-add');
    await revokeGrant(rc, 100);
    expect(await unblockAccount(rc, 100)).toBe(true);
    expect(await unblockAccount(rc, 100)).toBe(false);
    expect(await isBlocked(rc, 100)).toBe(false);
    expect(await isAllowed(rc, 100)).toBe(false);
  });

  it('revoking the owner deletes its grant but never blocks it (D-8)', async () => {
    const { rc, db } = setup();
    await addGrant(rc, TEST_OWNER_GITHUB_ID, 'owner', {}, 'admin-add');
    expect(await revokeGrant(rc, TEST_OWNER_GITHUB_ID)).toBe(true);
    expect(await blockAccount(rc, TEST_OWNER_GITHUB_ID, 'owner')).toBe(false);
    expect(await isBlocked(rc, TEST_OWNER_GITHUB_ID)).toBe(false);
    expect(await blockRows(db)).toEqual([]);
    expect(await isAllowed(rc, TEST_OWNER_GITHUB_ID)).toBe(true);
  });

  it('listBlockedAccounts is newest first', async () => {
    const { rc, deps } = setup();
    await blockAccount(rc, 100, 'alice');
    deps.clock.advance(HOUR);
    await blockAccount(rc, 200, 'bob');
    expect((await listBlockedAccounts(rc)).map((r) => r.github_login)).toEqual(['bob', 'alice']);
  });
});

describe('entitlement and storage cap (D-26, D-27)', () => {
  it('entitlementFor(null) is the tester plan with the 5 GB default cap', () => {
    expect(DEFAULT_STORAGE_CAP_BYTES).toBe(5368709120);
    expect(entitlementFor(null)).toEqual({ plan: 'tester', storageBytesCap: 5368709120, maxDevices: null, relay: true, inbox: true, vaultMaxMachines: null, lapse: null });
  });

  it('a grant with storage_cap_bytes = 2147483648 yields that cap', async () => {
    const { rc } = setup();
    const grant = await addGrant(rc, 100, 'alice', { storageCapBytes: 2147483648 }, 'admin-add');
    expect(entitlementFor(grant).storageBytesCap).toBe(2147483648);
    expect(entitlementFor({ storage_cap_bytes: null, entitlement: 'tester' }).storageBytesCap).toBe(DEFAULT_STORAGE_CAP_BYTES);
  });

  it('a free grant is the free plan with 3 machines; any other grant is tester (PAN-2356)', () => {
    expect(FREE_PLAN_MAX_MACHINES).toBe(3);
    expect(entitlementFor({ storage_cap_bytes: null, entitlement: 'free' })).toEqual({
      plan: 'free', storageBytesCap: FREE_STORAGE_CAP_BYTES, maxDevices: 3, relay: false, inbox: false, vaultMaxMachines: 2, lapse: null,
    });
    expect(entitlementFor({ storage_cap_bytes: null, entitlement: 'tester' })).toEqual({
      plan: 'tester', storageBytesCap: DEFAULT_STORAGE_CAP_BYTES, maxDevices: null, relay: true, inbox: true, vaultMaxMachines: null, lapse: null,
    });
  });

  it('quotaDecision allows exactly-at-cap and refuses one byte over', () => {
    const e = entitlementFor({ storage_cap_bytes: 1000, entitlement: 'tester' });
    expect(quotaDecision(e, 600, 400)).toEqual({ allowed: true });
    expect(quotaDecision(e, 600, 401)).toEqual({ allowed: false, reason: 'quota_exceeded', capBytes: 1000, usedBytes: 600 });
    expect(quotaDecision(e, 0, 0)).toEqual({ allowed: true });
    expect(quotaDecision(entitlementFor(null), DEFAULT_STORAGE_CAP_BYTES, 1).allowed).toBe(false);
  });
});
