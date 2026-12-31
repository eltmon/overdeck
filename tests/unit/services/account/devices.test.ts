import { describe, expect, it } from 'vitest';
import { randomHex, s256Challenge, sha256Hex, USER_CODE_ALPHABET, userCode } from '../../../../services/account/src/crypto.ts';
import {
  authenticateRequest,
  defaultLabel,
  deviceStatus,
  isValidEnvironmentId,
  isValidPlatform,
  listDevicesForUser,
  CLIENT_UPDATE_REQUIRED,
  mintDevice,
  normalizeLabel,
  renameDevice,
  revokeAllForUser,
  revokeDevice,
  verifyDeviceToken,
  devicePlatforms,
  systemName,
} from '../../../../services/account/src/devices.ts';
import { addGrant } from '../../../../services/account/src/grants.ts';
import { seedSubscription } from './helpers/billing.ts';
import { dumpAllTables } from './helpers/d1.ts';
import { call, dbOf, makeDeps, makeEnv, makeRc, TEST_OWNER_GITHUB_ID } from './helpers/harness.ts';

const MIN = 60_000;
const DAY = 86_400_000;
const ENV_A = '11111111-2222-4333-8444-555555555555';
const ENV_B = '66666666-7777-4888-9999-aaaaaaaaaaaa';

function setup() {
  const env = makeEnv();
  const deps = makeDeps({ now: Date.UTC(2026, 9, 1, 12) });
  const rc = makeRc({ env, deps });
  return { env, deps, rc, db: dbOf(env) };
}

/** mintDevice, asserting it minted (a refusal fails the test with its error). */
async function mint(...args: Parameters<typeof mintDevice>) {
  const result = await mintDevice(...args);
  if (!result.ok) throw new Error(`mintDevice refused: ${result.error}`);
  return result;
}

async function seedUser(rc: ReturnType<typeof makeRc>, userId: string, githubId: number) {
  await rc.env.DB.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)')
    .bind(userId, githubId, `user${githubId}`, rc.deps.now())
    .run();
}

describe('crypto helpers', () => {
  it('randomHex and sha256Hex produce lowercase hex of the right width', async () => {
    expect(randomHex(32)).toMatch(/^[0-9a-f]{64}$/);
    expect(randomHex(32)).not.toBe(randomHex(32));
    expect(await sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad');
  });

  it('s256Challenge matches the RFC 7636 appendix B vector', async () => {
    expect(await s256Challenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk')).toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM');
  });

  it('userCode is 8 letters from the unambiguous alphabet', () => {
    for (let i = 0; i < 50; i++) {
      const code = userCode();
      expect(code).toHaveLength(8);
      for (const ch of code) expect(USER_CODE_ALPHABET).toContain(ch);
    }
  });
});

describe('device records (PAN-4293 account-device-credentials)', () => {
  it('mints odd_ + 64 hex and stores only its SHA-256 hash', async () => {
    const { rc, db } = setup();
    await seedUser(rc, 'u1', TEST_OWNER_GITHUB_ID);
    const minted = await mint(rc, 'u1', 'linux-x64', ENV_A);
    expect(minted.token).toMatch(/^odd_[0-9a-f]{64}$/);
    expect(minted.label).toBe('Linux device');
    expect(minted.deviceId).toMatch(/^[0-9a-f-]{36}$/);
    const row = await db.prepare('SELECT token_hash FROM devices WHERE device_id = ?').bind(minted.deviceId).first<string>('token_hash');
    expect(row).toBe(await sha256Hex(minted.token));
    expect(dumpAllTables(db)).not.toContain(minted.token);
  });

  it('re-minting with the current token as proof keeps deviceId and label and kills the old token', async () => {
    const { rc, deps } = setup();
    await seedUser(rc, 'u1', TEST_OWNER_GITHUB_ID);
    const first = await mint(rc, 'u1', 'linux-x64', ENV_A);
    await renameDevice(rc, 'u1', first.deviceId, 'laptop');
    deps.clock.advance(MIN);
    const second = await mint(rc, 'u1', 'linux-arm64', ENV_A, first.token);
    expect(second.deviceId).toBe(first.deviceId);
    expect(second.label).toBe('laptop');
    expect(second.token).not.toBe(first.token);
    expect(await verifyDeviceToken(rc, first.token)).toEqual({ ok: false, error: 'invalid_token' });
    expect(await verifyDeviceToken(rc, second.token)).toMatchObject({ ok: true, environmentId: ENV_A });

    deps.clock.advance(MIN);
    const other = await mint(rc, 'u1', 'linux-x64', ENV_B);
    expect(other.deviceId).not.toBe(first.deviceId);
    expect((await listDevicesForUser(rc, 'u1')).map((d) => d.device_id)).toEqual([first.deviceId, other.deviceId]);
  });

  it('re-minting without proof adds a device that does not hold the environment and leaves the existing one alone', async () => {
    const { rc, deps } = setup();
    await seedUser(rc, 'u1', TEST_OWNER_GITHUB_ID);
    const first = await mint(rc, 'u1', 'linux-x64', ENV_A, '');
    await renameDevice(rc, 'u1', first.deviceId, 'laptop');
    deps.clock.advance(MIN);
    const second = await mint(rc, 'u1', 'linux-x64', ENV_A, '');
    expect(second.deviceId).not.toBe(first.deviceId);
    expect(second.label).toBe('Linux device');
    expect(await verifyDeviceToken(rc, first.token)).toMatchObject({ ok: true, deviceId: first.deviceId, environmentId: ENV_A });
    expect(await verifyDeviceToken(rc, second.token)).toMatchObject({ ok: true, deviceId: second.deviceId, environmentId: '' });
    const rows = await listDevicesForUser(rc, 'u1');
    expect(rows.map((d) => [d.device_id, d.label])).toEqual([
      [first.deviceId, 'laptop'],
      [second.deviceId, 'Linux device'],
    ]);
  });

  it('a token for another environment, another user, a revoked device or a malformed one is no proof', async () => {
    const { rc } = setup();
    await seedUser(rc, 'u1', TEST_OWNER_GITHUB_ID);
    await seedUser(rc, 'u2', TEST_OWNER_GITHUB_ID + 1);
    const holder = await mint(rc, 'u1', 'linux-x64', ENV_A, '');
    const otherEnv = await mint(rc, 'u1', 'linux-x64', ENV_B, '');
    const otherUser = await mint(rc, 'u2', 'linux-x64', ENV_A, '');
    const gone = await mint(rc, 'u1', 'linux-x64', ENV_A, '');
    expect(await revokeDevice(rc, 'u1', gone.deviceId)).toBe(true);

    for (const proof of [otherEnv.token, otherUser.token, gone.token, 'odd_not-a-token', '']) {
      const minted = await mint(rc, 'u1', 'linux-x64', ENV_A, proof);
      expect(minted.deviceId, proof).not.toBe(holder.deviceId);
      expect(await verifyDeviceToken(rc, minted.token), proof).toMatchObject({ ok: true, environmentId: '' });
    }
    expect(await verifyDeviceToken(rc, holder.token)).toMatchObject({ ok: true, deviceId: holder.deviceId, environmentId: ENV_A });
    expect((await listDevicesForUser(rc, 'u2')).map((d) => d.device_id)).toEqual([otherUser.deviceId]);
  });

  it('after the device holding the environment is revoked, the next sign-in holds it; existing unbound devices do not', async () => {
    const { rc } = setup();
    await seedUser(rc, 'u1', TEST_OWNER_GITHUB_ID);
    const holder = await mint(rc, 'u1', 'linux-x64', ENV_A, '');
    const unbound = await mint(rc, 'u1', 'linux-x64', ENV_A, '');
    expect(await revokeDevice(rc, 'u1', holder.deviceId)).toBe(true);
    expect(await verifyDeviceToken(rc, unbound.token)).toMatchObject({ ok: true, environmentId: '' });

    const next = await mint(rc, 'u1', 'linux-x64', ENV_A, '');
    expect(await verifyDeviceToken(rc, next.token)).toMatchObject({ ok: true, deviceId: next.deviceId, environmentId: ENV_A });
    // Proof of an unbound device rotates it in place and it stays unbound.
    const rotated = await mint(rc, 'u1', 'linux-x64', ENV_A, unbound.token);
    expect(rotated.deviceId).toBe(unbound.deviceId);
    expect(await verifyDeviceToken(rc, rotated.token)).toMatchObject({ ok: true, environmentId: '' });
  });

  it('two sign-ins racing for a free environment: one holds it, the other is unbound, neither fails', async () => {
    const { rc } = setup();
    await seedUser(rc, 'u1', TEST_OWNER_GITHUB_ID);
    const [a, b] = await Promise.all([mintDevice(rc, 'u1', 'linux-x64', ENV_A, ''), mintDevice(rc, 'u1', 'linux-x64', ENV_A, '')]);
    const envs = [await verifyDeviceToken(rc, a.token), await verifyDeviceToken(rc, b.token)].map((r) => (r.ok ? r.environmentId : 'refused'));
    expect(envs.sort()).toEqual(['', ENV_A]);
  });

  it('one proof rotates once: a second sign-in with the same old token adds a device instead', async () => {
    const { rc } = setup();
    await seedUser(rc, 'u1', TEST_OWNER_GITHUB_ID);
    const first = await mint(rc, 'u1', 'linux-x64', ENV_A, '');
    const rotated = await mint(rc, 'u1', 'linux-x64', ENV_A, first.token);
    const replayed = await mint(rc, 'u1', 'linux-x64', ENV_A, first.token);
    expect(rotated.deviceId).toBe(first.deviceId);
    expect(replayed.deviceId).not.toBe(first.deviceId);
    expect(await verifyDeviceToken(rc, rotated.token)).toMatchObject({ ok: true, environmentId: ENV_A });
    expect(await verifyDeviceToken(rc, replayed.token)).toMatchObject({ ok: true, environmentId: '' });

    // Two concurrent rotations with one proof: exactly one keeps the device id.
    const again = await Promise.all([mint(rc, 'u1', 'linux-x64', ENV_A, rotated.token), mint(rc, 'u1', 'linux-x64', ENV_A, rotated.token)]);
    expect(again.filter((m) => m.deviceId === first.deviceId)).toHaveLength(1);
  });

  it('a proven sign-in of a device that does not hold the environment takes it once no other active device does', async () => {
    const { rc } = setup();
    await seedUser(rc, 'u1', TEST_OWNER_GITHUB_ID);
    const holder = await mint(rc, 'u1', 'linux-x64', ENV_A, '');
    const stuck = await mint(rc, 'u1', 'linux-x64', ENV_A, '');
    const stillStuck = await mint(rc, 'u1', 'linux-x64', ENV_A, stuck.token);
    expect(stillStuck.deviceId).toBe(stuck.deviceId);
    expect(await verifyDeviceToken(rc, stillStuck.token)).toMatchObject({ ok: true, environmentId: '' });

    expect(await revokeDevice(rc, 'u1', holder.deviceId)).toBe(true);
    expect(await verifyDeviceToken(rc, stillStuck.token)).toMatchObject({ ok: true, environmentId: '' });
    const recovered = await mint(rc, 'u1', 'linux-x64', ENV_A, stillStuck.token);
    expect(recovered.deviceId).toBe(stuck.deviceId);
    expect(await verifyDeviceToken(rc, recovered.token)).toMatchObject({ ok: true, deviceId: stuck.deviceId, environmentId: ENV_A });
    expect((await listDevicesForUser(rc, 'u1')).map((d) => [d.device_id, d.environment_bound])).toEqual([[stuck.deviceId, 1]]);
  });

  it('when the free-environment check loses a race, the unique index refuses the second holder and the sign-in is unbound', async () => {
    const { env, deps } = setup();
    const rc = makeRc({ env, deps });
    await seedUser(rc, 'u1', TEST_OWNER_GITHUB_ID);
    const holder = await mint(rc, 'u1', 'linux-x64', ENV_A, '');
    // The holder check reads "free" (as if the holder's insert had not landed yet), so the bound insert hits UNIQUE.
    const realDb = env.DB;
    const racingDb = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop !== 'prepare') return Reflect.get(target, prop, receiver);
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!sql.startsWith('SELECT 1 AS held')) return stmt;
          return { bind: () => ({ first: async () => null }) } as unknown as typeof stmt;
        };
      },
    });
    const raced = await mint(makeRc({ env: { ...env, DB: racingDb }, deps }), 'u1', 'linux-x64', ENV_A, '');
    expect(raced.deviceId).not.toBe(holder.deviceId);
    expect(await verifyDeviceToken(rc, raced.token)).toMatchObject({ ok: true, environmentId: '' });
    expect(await verifyDeviceToken(rc, holder.token)).toMatchObject({ ok: true, environmentId: ENV_A });
  });

  it('when a proven rotation loses the bind race, the unique index refuses the bind and the device rotates unbound', async () => {
    const { env, deps } = setup();
    const rc = makeRc({ env, deps });
    await seedUser(rc, 'u1', TEST_OWNER_GITHUB_ID);
    const holder = await mint(rc, 'u1', 'linux-x64', ENV_A, '');
    const stuck = await mint(rc, 'u1', 'linux-x64', ENV_A, '');
    expect(await verifyDeviceToken(rc, stuck.token)).toMatchObject({ ok: true, environmentId: '' });
    // The holder check reads "free" (as if the holder had just been revoked and a racing sign-in re-bound it), so the
    // rotation tries to bind and the UPDATE hits UNIQUE.
    const realDb = env.DB;
    const racingDb = new Proxy(realDb, {
      get(target, prop, receiver) {
        if (prop !== 'prepare') return Reflect.get(target, prop, receiver);
        return (sql: string) => {
          const stmt = target.prepare(sql);
          if (!sql.startsWith('SELECT 1 AS held')) return stmt;
          return { bind: () => ({ first: async () => null }) } as unknown as typeof stmt;
        };
      },
    });
    const rotated = await mint(makeRc({ env: { ...env, DB: racingDb }, deps }), 'u1', 'linux-x64', ENV_A, stuck.token);
    expect(rotated.deviceId).toBe(stuck.deviceId);
    expect(rotated.token).not.toBe(stuck.token);
    expect(await verifyDeviceToken(rc, rotated.token)).toMatchObject({ ok: true, deviceId: stuck.deviceId, environmentId: '' });
    expect(await verifyDeviceToken(rc, stuck.token)).toMatchObject({ ok: false });
    expect(await verifyDeviceToken(rc, holder.token)).toMatchObject({ ok: true, deviceId: holder.deviceId, environmentId: ENV_A });
    expect((await listDevicesForUser(rc, 'u1')).map((d) => [d.device_id, d.environment_bound]).sort()).toEqual(
      [[holder.deviceId, 1], [stuck.deviceId, 0]].sort(),
    );
  });

  it('an older client (no current_token field) signing in again on a desktop is refused with the update message; nothing changes', async () => {
    const { rc } = setup();
    await seedUser(rc, 'u1', TEST_OWNER_GITHUB_ID);
    const holder = await mint(rc, 'u1', 'linux-x64', ENV_A);
    expect(holder.ok).toBe(true);
    for (const platform of ['linux-x64', 'darwin-arm64', 'win32-x64']) {
      expect(await mintDevice(rc, 'u1', platform, ENV_A), platform).toEqual({ ok: false, error: CLIENT_UPDATE_REQUIRED });
    }
    expect(CLIENT_UPDATE_REQUIRED).toBe('update_overdeck_then_sign_in_again');
    expect((await listDevicesForUser(rc, 'u1')).length).toBe(1);
    expect(await verifyDeviceToken(rc, holder.ok ? holder.token : '')).toMatchObject({ ok: true, environmentId: ENV_A });

    // A phone or a browser is never refused: it does not register as a machine.
    for (const platform of ['ios-arm64', 'android-arm64', 'web']) {
      const minted = await mint(rc, 'u1', platform, ENV_A);
      expect(minted.ok, platform).toBe(true);
    }
    // A free environment is not refused either.
    expect((await mintDevice(rc, 'u1', 'linux-x64', ENV_B)).ok).toBe(true);
  });

  it('rejects an invalid platform and a non-UUID environmentId', async () => {
    const { rc } = setup();
    await seedUser(rc, 'u1', TEST_OWNER_GITHUB_ID);
    expect(isValidPlatform('linux-x64')).toBe(true);
    expect(isValidPlatform('freebsd-x64')).toBe(false);
    expect(isValidPlatform('linux-x86')).toBe(false);
    expect(isValidPlatform('ios-arm64')).toBe(true);
    expect(isValidPlatform('android-arm64')).toBe(true);
    expect(isValidPlatform('ios-x64')).toBe(false);
    expect(isValidPlatform('android-x64')).toBe(false);
    expect(isValidPlatform('ios-arm')).toBe(false);
    expect(isValidPlatform('iphone-arm64')).toBe(false);
    expect(isValidEnvironmentId(ENV_A)).toBe(true);
    expect(isValidEnvironmentId(ENV_B.toUpperCase())).toBe(false);
    expect(isValidEnvironmentId('11111111-2222-1333-8444-555555555555')).toBe(false);
    await expect(mintDevice(rc, 'u1', 'freebsd-x64', ENV_A)).rejects.toThrow(/platform/);
    await expect(mintDevice(rc, 'u1', 'linux-x64', 'not-a-uuid')).rejects.toThrow(/environmentId/);
  });

  it('names the system of a desktop platform and lists the platform of every device, revoked ones too (PAN-7909)', async () => {
    expect(['linux-x64', 'darwin-arm64', 'win32-x64', 'ios-arm64', 'web'].map(systemName)).toEqual(['Linux', 'macOS', 'Windows', null, null]);

    const { rc } = setup();
    await seedUser(rc, 'u1', 1);
    await seedUser(rc, 'u2', 2);
    const desk = await mint(rc, 'u1', 'linux-x64', ENV_A);
    const laptop = await mint(rc, 'u1', 'darwin-arm64', ENV_B);
    await mint(rc, 'u2', 'win32-x64', ENV_A);
    await revokeDevice(rc, 'u1', laptop.deviceId);
    expect(await devicePlatforms(rc, 'u1')).toEqual(new Map([[desk.deviceId, 'linux-x64'], [laptop.deviceId, 'darwin-arm64']]));
  });

  it('default labels follow D-17 and labels are validated', () => {
    expect(defaultLabel('linux-x64')).toBe('Linux device');
    expect(defaultLabel('darwin-arm64')).toBe('macOS device');
    expect(defaultLabel('win32-x64')).toBe('Windows device');
    expect(defaultLabel('ios-arm64')).toBe('iPhone');
    expect(defaultLabel('android-arm64')).toBe('Android phone');
    expect(normalizeLabel('  my laptop ')).toBe('my laptop');
    expect(normalizeLabel('')).toBeNull();
    expect(normalizeLabel('   ')).toBeNull();
    expect(normalizeLabel('x'.repeat(65))).toBeNull();
    expect(normalizeLabel('x'.repeat(64))).toBe('x'.repeat(64));
    expect(normalizeLabel('bad\u0007label')).toBeNull();
    expect(normalizeLabel(42)).toBeNull();
  });
});

describe('verifyDeviceToken (FR-5, FR-6)', () => {
  it('returns every error code from its scenario', async () => {
    const { rc, deps, db } = setup();
    expect(await verifyDeviceToken(rc, 'nope')).toEqual({ ok: false, error: 'invalid_token' });
    expect(await verifyDeviceToken(rc, `odd_${'0'.repeat(64)}`)).toEqual({ ok: false, error: 'invalid_token' });

    await seedUser(rc, 'u-tester', 100);
    await addGrant(rc, 100, 'tester', { expiresAt: deps.now() + 60 * MIN }, 'admin-add');
    const tester = await mint(rc, 'u-tester', 'darwin-arm64', ENV_A);
    expect((await verifyDeviceToken(rc, tester.token)).ok).toBe(true);

    deps.clock.advance(61 * MIN);
    expect(await verifyDeviceToken(rc, tester.token)).toEqual({ ok: false, error: 'grant_expired' });

    await seedUser(rc, 'u-nogrant', 200);
    const nogrant = await mint(rc, 'u-nogrant', 'linux-x64', ENV_A);
    expect(await verifyDeviceToken(rc, nogrant.token)).toEqual({ ok: false, error: 'grant_expired' });

    expect(await revokeDevice(rc, 'u-tester', tester.deviceId)).toBe(true);
    expect(await verifyDeviceToken(rc, tester.token)).toEqual({ ok: false, error: 'device_revoked' });
    expect(await revokeDevice(rc, 'u-tester', tester.deviceId)).toBe(false);

    await db.prepare('UPDATE users SET deleted_at = ? WHERE user_id = ?').bind(deps.now(), 'u-tester').run();
    expect(await verifyDeviceToken(rc, tester.token)).toEqual({ ok: false, error: 'account_deleted' });
  });

  it('ok: true carries the grant’s storage cap, and the owner gets the default cap with no grant', async () => {
    const { rc } = setup();
    await seedUser(rc, 'u-tester', 100);
    await addGrant(rc, 100, 'tester', { storageCapBytes: 2147483648 }, 'admin-add');
    const tester = await mint(rc, 'u-tester', 'linux-x64', ENV_A);
    expect(await verifyDeviceToken(rc, tester.token)).toEqual({
      ok: true,
      userId: 'u-tester',
      githubId: 100,
      githubLogin: 'user100',
      deviceId: tester.deviceId,
      // PAN-5700: the environment the device was minted for, so connect can bind its hello.
      environmentId: ENV_A,
      entitlement: { plan: 'tester', storageBytesCap: 2147483648, maxDevices: null, relay: true, inbox: true, vaultMaxMachines: null, lapse: null },
    });

    await seedUser(rc, 'u-owner', TEST_OWNER_GITHUB_ID);
    const owner = await mint(rc, 'u-owner', 'linux-x64', ENV_A);
    expect(await verifyDeviceToken(rc, owner.token)).toMatchObject({ ok: true, entitlement: { storageBytesCap: 5368709120 } });
  });

  it('a free grant verifies as the free plan with maxDevices 3; tester and owner stay unlimited (PAN-2356)', async () => {
    const { rc, db } = setup();
    await seedUser(rc, 'u-free', 300);
    await addGrant(rc, 300, 'free-user', {}, 'admin-add');
    await db.prepare("UPDATE grants SET entitlement = 'free' WHERE github_id = ?").bind(300).run();
    const free = await mint(rc, 'u-free', 'linux-x64', ENV_A);
    expect(await verifyDeviceToken(rc, free.token)).toMatchObject({ ok: true, entitlement: { plan: 'free', maxDevices: 3 } });

    await seedUser(rc, 'u-tester', 100);
    await addGrant(rc, 100, 'tester', {}, 'admin-add');
    const tester = await mint(rc, 'u-tester', 'linux-x64', ENV_A);
    expect(await verifyDeviceToken(rc, tester.token)).toMatchObject({ ok: true, entitlement: { plan: 'tester', maxDevices: null } });

    await seedUser(rc, 'u-owner', TEST_OWNER_GITHUB_ID);
    const owner = await mint(rc, 'u-owner', 'linux-x64', ENV_A);
    expect(await verifyDeviceToken(rc, owner.token)).toMatchObject({ ok: true, entitlement: { plan: 'tester', maxDevices: null } });
  });

  it('a subscriber without a grant verifies as anywhere, then free with a lapse; a revoked row alone is grant_expired (PAN-4294 FR-7)', async () => {
    const { rc, deps, db } = setup();
    await seedUser(rc, 'u-sub', 400);
    const paidThrough = deps.now() + 10 * MIN;
    await seedSubscription(rc.env, { subscriptionId: 'sub_1', userId: 'u-sub', productKey: 'anywhere_monthly_relay', paidThrough });
    const sub = await mint(rc, 'u-sub', 'linux-x64', ENV_A);
    expect(await verifyDeviceToken(rc, sub.token)).toMatchObject({
      ok: true,
      entitlement: { plan: 'anywhere', relay: true, inbox: true, maxDevices: null, storageBytesCap: 100 * 1024 ** 3, lapse: null },
    });

    deps.clock.advance(11 * MIN);
    expect(await verifyDeviceToken(rc, sub.token)).toMatchObject({
      ok: true,
      entitlement: { plan: 'free', relay: false, inbox: false, maxDevices: 3, lapse: { lapsedAt: paidThrough, graceEndsAt: paidThrough + 30 * 86_400_000 } },
    });

    await db.prepare('UPDATE subscriptions SET revoked_at = ? WHERE subscription_id = ?').bind(deps.now(), 'sub_1').run();
    expect(await verifyDeviceToken(rc, sub.token)).toEqual({ ok: false, error: 'grant_expired' });
  });

  it('GET /v1/me shows the running plan, not a cancelled one that lasts longer (PAN-8156)', async () => {
    const { env, deps, rc } = setup();
    await seedUser(rc, 'u-sub', 400);
    await seedSubscription(env, { subscriptionId: 'sub_annual', userId: 'u-sub', productKey: 'anywhere_annual', status: 'canceled', paidThrough: deps.now() + 300 * DAY });
    await seedSubscription(env, { subscriptionId: 'sub_monthly', userId: 'u-sub', productKey: 'anywhere_monthly_relay', paidThrough: deps.now() + 30 * DAY });
    const sub = await mint(rc, 'u-sub', 'linux-x64', ENV_A);
    const res = await call('GET', '/v1/me', { env, deps, headers: { Authorization: `Bearer ${sub.token}` } });
    expect(await res.json()).toMatchObject({ entitlement: { plan: 'anywhere', relay: true } });
  });

  it('deviceStatus reports the plan verifyDevice reports, through a purchase, a lapse and an ended plan (PAN-8156)', async () => {
    const { deps, rc, db } = setup();
    await addGrant(rc, 400, 'user400', {}, 'open-signup');
    await db.prepare("UPDATE grants SET entitlement = 'free'").run();
    await seedUser(rc, 'u-sub', 400);
    const sub = await mint(rc, 'u-sub', 'linux-x64', ENV_A);
    const plans = async () => {
      const status = await deviceStatus(rc, sub.deviceId);
      const verified = await verifyDeviceToken(rc, sub.token);
      if (!status.active || !verified.ok) throw new Error('the device must stay active');
      const { plan, relay, maxDevices } = verified.entitlement;
      expect(status.entitlement).toEqual({ plan, relay, maxDevices });
      return status.entitlement;
    };
    expect(await plans()).toEqual({ plan: 'free', relay: false, maxDevices: 3 });
    await seedSubscription(rc.env, { subscriptionId: 'sub_1', userId: 'u-sub', productKey: 'anywhere_monthly_relay', paidThrough: deps.now() + 30 * DAY });
    expect(await plans()).toEqual({ plan: 'anywhere', relay: true, maxDevices: null });
    await db.prepare('UPDATE subscriptions SET ended_at = ?').bind(deps.now()).run();
    expect(await plans()).toMatchObject({ plan: 'free' });
    await db.prepare('UPDATE subscriptions SET ended_at = NULL').run();
    deps.clock.advance(31 * DAY);
    expect(await plans()).toMatchObject({ plan: 'free' });
  });

  it('deviceStatus reports no plan once the grant expired, although the device stays active (PAN-8156)', async () => {
    const { deps, rc } = setup();
    await addGrant(rc, 400, 'user400', { expiresAt: deps.now() + MIN }, 'admin-add');
    await seedUser(rc, 'u-tester', 400);
    const device = await mint(rc, 'u-tester', 'linux-x64', ENV_A);
    expect(await deviceStatus(rc, device.deviceId)).toMatchObject({ active: true, entitlement: { plan: 'tester' } });
    deps.clock.advance(2 * MIN);
    expect(await deviceStatus(rc, device.deviceId)).toEqual({ active: true, tokenHash: await sha256Hex(device.token) });
  });

  it('reflects a changed github_login on the next verify (AC2)', async () => {
    const { rc, db } = setup();
    await seedUser(rc, 'u-tester', 100);
    await addGrant(rc, 100, 'tester', {}, 'admin-add');
    const tester = await mint(rc, 'u-tester', 'linux-x64', ENV_A);
    expect(await verifyDeviceToken(rc, tester.token)).toMatchObject({ ok: true, githubLogin: 'user100' });

    await db.prepare('UPDATE users SET github_login = ? WHERE user_id = ?').bind('renamed-user', 'u-tester').run();
    expect(await verifyDeviceToken(rc, tester.token)).toMatchObject({ ok: true, githubLogin: 'renamed-user' });
  });

  it('writes last_used_at on first verify, leaves it 4 minutes later and rewrites it 6 minutes later (D-18)', async () => {
    const { rc, deps, db } = setup();
    await seedUser(rc, 'u1', TEST_OWNER_GITHUB_ID);
    const minted = await mint(rc, 'u1', 'linux-x64', ENV_A);
    const lastUsed = () => db.prepare('SELECT last_used_at FROM devices WHERE device_id = ?').bind(minted.deviceId).first<number | null>('last_used_at');
    expect(await lastUsed()).toBeNull();

    const t0 = deps.now();
    await verifyDeviceToken(rc, minted.token);
    expect(await lastUsed()).toBe(t0);

    deps.clock.advance(4 * MIN);
    await verifyDeviceToken(rc, minted.token);
    expect(await lastUsed()).toBe(t0);

    deps.clock.advance(2 * MIN);
    await verifyDeviceToken(rc, minted.token);
    expect(await lastUsed()).toBe(t0 + 6 * MIN);
  });
});

describe('authenticateRequest (D-15)', () => {
  it('maps missing or bad tokens to 401 with WWW-Authenticate and expired grants to 403 unless allowed', async () => {
    const { rc, deps } = setup();
    const none = await authenticateRequest(new Request('https://account.test/v1/me'), rc);
    expect(none.ok).toBe(false);
    if (!none.ok) {
      expect(none.response.status).toBe(401);
      expect(none.response.headers.get('WWW-Authenticate')).toBe('Bearer error="invalid_token"');
      expect(await none.response.json()).toEqual({ error: 'invalid_token' });
    }

    await seedUser(rc, 'u1', 100);
    await addGrant(rc, 100, 'tester', { expiresAt: deps.now() + MIN }, 'admin-add');
    const minted = await mint(rc, 'u1', 'win32-x64', ENV_A);
    const req = () => new Request('https://account.test/v1/me', { headers: { Authorization: `Bearer ${minted.token}` } });

    const live = await authenticateRequest(req(), rc);
    expect(live.ok).toBe(true);
    if (live.ok) expect(live.auth).toMatchObject({ userId: 'u1', githubId: 100, githubLogin: 'user100', deviceId: minted.deviceId, grantExpired: false, grantExpiresAt: deps.now() + MIN });

    deps.clock.advance(2 * MIN);
    const expired = await authenticateRequest(req(), rc);
    expect(expired.ok).toBe(false);
    if (!expired.ok) {
      expect(expired.response.status).toBe(403);
      expect(await expired.response.json()).toEqual({ error: 'grant_expired' });
    }
    const allowed = await authenticateRequest(req(), rc, { allowExpiredGrant: true });
    expect(allowed.ok).toBe(true);
    if (allowed.ok) expect(allowed.auth.grantExpired).toBe(true);

    await revokeAllForUser(rc, 'u1', 'operator');
    const revoked = await authenticateRequest(req(), rc, { allowExpiredGrant: true });
    expect(revoked.ok).toBe(false);
    if (!revoked.ok) expect(await revoked.response.json()).toEqual({ error: 'device_revoked' });
  });

  it('rename and revoke act only on the caller’s own active devices', async () => {
    const { rc } = setup();
    await seedUser(rc, 'u1', TEST_OWNER_GITHUB_ID);
    await seedUser(rc, 'u2', 100);
    const mine = await mint(rc, 'u1', 'linux-x64', ENV_A);
    const theirs = await mint(rc, 'u2', 'linux-x64', ENV_A);
    expect(await renameDevice(rc, 'u1', theirs.deviceId, 'hijack')).toBeNull();
    expect(await revokeDevice(rc, 'u1', theirs.deviceId)).toBe(false);
    expect((await renameDevice(rc, 'u1', mine.deviceId, 'desk'))?.label).toBe('desk');
    expect(await revokeAllForUser(rc, 'u2', 'account-deletion')).toBe(1);
    expect(await verifyDeviceToken(rc, theirs.token)).toEqual({ ok: false, error: 'device_revoked' });
  });
});
