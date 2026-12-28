import { describe, expect, it } from 'vitest';
import { mintDevice, revokeAllForUser, type MintedDevice } from '../../../../services/account/src/devices.ts';
import type { RequestContext } from '../../../../services/account/src/env.ts';
import { addGrant, revokeGrant } from '../../../../services/account/src/grants.ts';
import { claimHostname } from '../../../../services/account/src/mcp-hostnames.ts';
import { makeAccountClient } from './helpers/account.ts';
import { call, dbOf, fakeCtx, makeDeps, makeEnv, makeRc } from './helpers/harness.ts';

let nextEnv = 1;

async function device(rc: RequestContext, userId: string): Promise<MintedDevice> {
  const minted = await mintDevice(rc, userId, 'linux-x64', `11111111-2222-4333-8444-${String(nextEnv++).padStart(12, '0')}`);
  if (!minted.ok) throw new Error(`mintDevice failed: ${minted.error}`);
  return minted;
}

/** Alice (two devices) and Bob (one device), each device holding a claimed relay hostname. */
async function setup() {
  const env = makeEnv();
  const deps = makeDeps({ now: Date.UTC(2026, 11, 3, 12) });
  const rc = makeRc({ env, deps });
  await rc.env.DB.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?), (?, ?, ?, ?)')
    .bind('u-alice', 100, 'alice', deps.now(), 'u-bob', 200, 'bob', deps.now())
    .run();
  await addGrant(rc, 100, 'alice', {}, 'admin-add');
  await addGrant(rc, 200, 'bob', {}, 'admin-add');
  const alice = await device(rc, 'u-alice');
  const alice2 = await device(rc, 'u-alice');
  const bob = await device(rc, 'u-bob');
  for (const [userId, d] of [['u-alice', alice], ['u-alice', alice2], ['u-bob', bob]] as const) {
    const claimed = await claimHostname(rc, userId, d.deviceId);
    if (!claimed.ok) throw new Error('claim failed');
  }
  deps.clock.advance(1_000);
  return { env, deps, rc, db: dbOf(env), alice, alice2, bob };
}

async function releasedAt(rc: RequestContext, deviceId: string): Promise<number | null> {
  return rc.env.DB.prepare('SELECT released_at FROM mcp_hostnames WHERE device_id = ?').bind(deviceId).first<number | null>('released_at');
}

describe('relay hostnames are released when devices are revoked (PAN-5490 W-7)', () => {
  it('DELETE /v1/devices/:id releases that device only, and a new device can claim again', async () => {
    const { env, deps, rc, alice, alice2, bob } = await setup();
    // PAN-5888: a device token revokes only itself (sign-out).
    const res = await call('DELETE', `/v1/devices/${alice.deviceId}`, { env, deps, headers: { Authorization: `Bearer ${alice.token}` } });
    expect(res.status).toBe(204);
    expect(await releasedAt(rc, alice.deviceId)).toBe(deps.now());
    expect(await releasedAt(rc, alice2.deviceId)).toBeNull();
    expect(await releasedAt(rc, bob.deviceId)).toBeNull();

    const before = await rc.env.DB.prepare('SELECT label FROM mcp_hostnames WHERE device_id = ?').bind(alice.deviceId).first<string>('label');
    const replacement = await device(rc, 'u-alice');
    const claimed = await claimHostname(rc, 'u-alice', replacement.deviceId);
    expect(claimed).toMatchObject({ ok: true, created: true });
    if (claimed.ok) expect(claimed.hostname.label).not.toBe(before);
  });

  it('revokeAllForUser releases every hostname of the user', async () => {
    const { deps, rc, alice, alice2, bob } = await setup();
    await revokeAllForUser(rc, 'u-alice', 'operator');
    expect(await releasedAt(rc, alice.deviceId)).toBe(deps.now());
    expect(await releasedAt(rc, alice2.deviceId)).toBe(deps.now());
    expect(await releasedAt(rc, bob.deviceId)).toBeNull();
  });

  it('revokeGrant (block) releases every hostname of the account', async () => {
    const { deps, rc, alice, alice2, bob } = await setup();
    expect(await revokeGrant(rc, 100)).toBe(true);
    expect(await releasedAt(rc, alice.deviceId)).toBe(deps.now());
    expect(await releasedAt(rc, alice2.deviceId)).toBe(deps.now());
    expect(await releasedAt(rc, bob.deviceId)).toBeNull();
  });

  it('deleting the account on the account page releases every hostname of the account', async () => {
    const { env, deps, rc, alice, alice2, bob } = await setup();
    // The deletion job replaces the ids on the released rows (PAN-7698), so look them up by label.
    const labelOf = (deviceId: string) => rc.env.DB.prepare('SELECT label FROM mcp_hostnames WHERE device_id = ?').bind(deviceId).first<string>('label');
    const released = (label: string | null) => rc.env.DB.prepare('SELECT released_at FROM mcp_hostnames WHERE label = ?').bind(label).first<number | null>('released_at');
    const [first, second, other] = [await labelOf(alice.deviceId), await labelOf(alice2.deviceId), await labelOf(bob.deviceId)];
    // PAN-5888: deletion runs only from the account page's web session.
    const client = await makeAccountClient(env, deps, 'u-alice', { githubId: 100, login: 'alice' });
    const ctx = fakeCtx();
    const res = await client.post('/account/delete/confirm', { confirm: 'alice' }, { ctx });
    expect(res.status).toBe(200);
    await ctx.drain();
    expect(await released(first)).toBe(deps.now());
    expect(await released(second)).toBe(deps.now());
    expect(await released(other)).toBeNull();
  });
});
