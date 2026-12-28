/**
 * PAN-5701: revoking a device closes its open directory sockets now (a push to the connect
 * Worker's per-user Directory object), and AccountRpc.deviceStatus answers the connect and share
 * Workers' periodic re-check.
 */
import { describe, expect, it } from 'vitest';
import { sha256Hex } from '../../../../services/account/src/crypto.ts';
import { deviceStatus, mintDevice, revokeAllForUser, revokeDevice } from '../../../../services/account/src/devices.ts';
import { revokeGrant } from '../../../../services/account/src/grants.ts';
import { makeDeps, makeEnv, makeRc } from './helpers/harness.ts';

const ENV_A = '11111111-2222-4333-8444-555555555555';
const ENV_B = '11111111-2222-4333-8444-666666666666';

interface Push { name: string; path: string; body: unknown }

function fakeDirectory(fail = false) {
  const pushes: Push[] = [];
  const ns = {
    idFromName: (name: string) => ({ name }),
    get: (id: { name: string }) => ({
      fetch: async (input: string, init: RequestInit = {}) => {
        if (fail) throw new Error('connect unavailable');
        pushes.push({ name: id.name, path: new URL(input).pathname, body: JSON.parse(String(init.body ?? 'null')) });
        return new Response(JSON.stringify({ closed: 1, forgotten: 1 }), { status: 200 });
      },
    }),
  };
  return { ns: ns as unknown as DurableObjectNamespace, pushes };
}

async function setup(directory = fakeDirectory()) {
  const env = makeEnv({ DIRECTORY: directory.ns });
  const rc = makeRc({ env, deps: makeDeps({ now: Date.UTC(2026, 10, 30, 12) }) });
  await rc.env.DB.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)')
    .bind('u-1', 101, 'user101', rc.deps.now())
    .run();
  return { rc, directory };
}

describe('device revocation push (PAN-5701)', () => {
  it("pushes a single revocation to the user's Directory object", async () => {
    const { rc, directory } = await setup();
    const device = await mintDevice(rc, 'u-1', 'linux-x64', ENV_A);
    expect(await revokeDevice(rc, 'u-1', device.deviceId)).toBe(true);
    expect(directory.pushes).toEqual([{ name: 'u-1', path: '/revoke-device', body: { deviceId: device.deviceId } }]);
  });

  it('pushes nothing when there was nothing to revoke', async () => {
    const { rc, directory } = await setup();
    expect(await revokeDevice(rc, 'u-1', 'no-such-device')).toBe(false);
    expect(directory.pushes).toEqual([]);
  });

  it('pushes an account-wide revocation for revokeAllForUser', async () => {
    const { rc, directory } = await setup();
    await mintDevice(rc, 'u-1', 'linux-x64', ENV_A);
    await mintDevice(rc, 'u-1', 'linux-x64', ENV_B);
    expect(await revokeAllForUser(rc, 'u-1', 'operator')).toBe(2);
    expect(directory.pushes).toEqual([{ name: 'u-1', path: '/revoke-device', body: { deviceId: null } }]);
  });

  it('pushes an account-wide revocation for the operator grant revoke (the admin path)', async () => {
    const { rc, directory } = await setup();
    await mintDevice(rc, 'u-1', 'linux-x64', ENV_A);
    await revokeGrant(rc, 101);
    expect(directory.pushes).toEqual([{ name: 'u-1', path: '/revoke-device', body: { deviceId: null } }]);
  });

  it('still revokes when the push fails (the periodic re-check closes the sockets)', async () => {
    const { rc } = await setup(fakeDirectory(true));
    const device = await mintDevice(rc, 'u-1', 'linux-x64', ENV_A);
    expect(await revokeDevice(rc, 'u-1', device.deviceId)).toBe(true);
    expect(await deviceStatus(rc, device.deviceId)).toEqual({ active: false, reason: 'device_revoked' });
  });
});

describe('deviceStatus (PAN-5701)', () => {
  it('reports active, revoked, unknown and deleted-account devices', async () => {
    const { rc } = await setup();
    const device = await mintDevice(rc, 'u-1', 'linux-x64', ENV_A);
    // PAN-6231: the active result also carries the device's current token hash.
    expect(await deviceStatus(rc, device.deviceId)).toEqual({ active: true, tokenHash: await sha256Hex(device.token) });
    expect(await deviceStatus(rc, 'no-such-device')).toEqual({ active: false, reason: 'unknown_device' });
    await rc.env.DB.prepare('UPDATE users SET deleted_at = ? WHERE user_id = ?').bind(rc.deps.now(), 'u-1').run();
    expect(await deviceStatus(rc, device.deviceId)).toEqual({ active: false, reason: 'account_deleted' });
  });
});
