/** AccountRpc.vaultEntitlement: what the vault asks before it deletes a lapsed vault (PAN-4297 WI-3). */
import { describe, expect, it } from 'vitest';
import { mintDevice, vaultEntitlement, verifyDeviceToken } from '../../../../services/account/src/devices.ts';
import { addGrant } from '../../../../services/account/src/grants.ts';
import { seedSubscription } from './helpers/billing.ts';
import { makeDeps, makeEnv, makeRc, TEST_OWNER_GITHUB_ID } from './helpers/harness.ts';

const DAY = 86_400_000;
const NOW = Date.UTC(2026, 9, 1, 12);

function setup() {
  const rc = makeRc({ env: makeEnv(), deps: makeDeps({ now: NOW }) });
  const seedUser = (userId: string, githubId: number, deletedAt: number | null = null) =>
    rc.env.DB.prepare('INSERT INTO users (user_id, github_id, github_login, created_at, deleted_at) VALUES (?, ?, ?, ?, ?)').bind(userId, githubId, `user${githubId}`, NOW, deletedAt).run();
  return { rc, seedUser };
}

describe('vaultEntitlement', () => {
  it('gives the same entitlement as the token of a device, for every kind of account', async () => {
    const { rc, seedUser } = setup();
    await seedUser('owner', TEST_OWNER_GITHUB_ID);
    await seedUser('granted', 2);
    await addGrant(rc, 2, 'user2', { storageCapBytes: 123 }, 'admin-add');
    await seedUser('paid', 3);
    await seedSubscription(rc.env, { subscriptionId: 's3', userId: 'paid', paidThrough: NOW + DAY });
    await seedUser('lapsed', 4);
    await seedSubscription(rc.env, { subscriptionId: 's4', userId: 'lapsed', status: 'canceled', paidThrough: NOW - DAY });
    // PAN-8156: the operator ended this plan before its paid time ran out.
    await seedUser('ended', 8);
    await seedSubscription(rc.env, { subscriptionId: 's8', userId: 'ended', paidThrough: NOW + DAY, endedAt: NOW - DAY });
    for (const [index, userId] of ['owner', 'granted', 'paid', 'lapsed', 'ended'].entries()) {
      const minted = await mintDevice(rc, userId, 'linux-x64', `11111111-2222-4333-8444-55555555555${index}`);
      if (!minted.ok) throw new Error(minted.error);
      const verified = await verifyDeviceToken(rc, minted.token);
      if (!verified.ok) throw new Error(verified.error);
      expect(await vaultEntitlement(rc, userId), userId).toEqual({ ok: true, entitlement: verified.entitlement });
    }
    expect(await vaultEntitlement(rc, 'lapsed')).toMatchObject({ entitlement: { plan: 'free', lapse: { lapsedAt: NOW - DAY, deletesAt: NOW + 59 * DAY } } });
    expect(await vaultEntitlement(rc, 'ended')).toMatchObject({ entitlement: { plan: 'free', lapse: { lapsedAt: NOW - DAY } } });
  });

  it('gives none for an account that is deleted, unknown or without access', async () => {
    const { rc, seedUser } = setup();
    await seedUser('deleted', 5, NOW);
    await seedUser('revoked', 6);
    await seedUser('expired', 7);
    await addGrant(rc, 7, 'user7', { expiresAt: NOW - 1 }, 'admin-add');
    expect(await vaultEntitlement(rc, 'deleted')).toEqual({ ok: false, error: 'account_deleted' });
    expect(await vaultEntitlement(rc, 'unknown')).toEqual({ ok: false, error: 'account_deleted' });
    expect(await vaultEntitlement(rc, 'revoked')).toEqual({ ok: false, error: 'no_access' });
    expect(await vaultEntitlement(rc, 'expired')).toEqual({ ok: false, error: 'no_access' });
  });
});
