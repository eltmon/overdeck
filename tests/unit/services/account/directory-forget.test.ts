/**
 * PAN-7699: the account Worker records which revoked devices the directory deleted the records of,
 * and the hourly cron pushes the others again.
 */
import { describe, expect, it, vi } from 'vitest';
import { mintDevice, revokeAllForUser, revokeDevice } from '../../../../services/account/src/devices.ts';
import type { Env } from '../../../../services/account/src/env.ts';
import { revokeGrant } from '../../../../services/account/src/grants.ts';
import { runMaintenance } from '../../../../services/account/src/maintenance.ts';
import { call, dbOf, makeDeps, makeEnv, makeRc } from './helpers/harness.ts';

const NOW = Date.UTC(2026, 11, 28, 12);
const HOUR = 3_600_000;
const ENV_A = '11111111-2222-4333-8444-555555555555';
const ENV_B = '11111111-2222-4333-8444-666666666666';

interface Push { name: string; deviceId: string | null }

/** A directory that answers as the connect Worker does; `answer` picks what one push gets. */
function fakeDirectory(answer: (push: Push) => unknown = () => ({ closed: 0, forgotten: 1 })) {
  const pushes: Push[] = [];
  const directory = {
    pushes,
    answer,
    ns: {
      idFromName: (name: string) => ({ name }),
      get: (id: { name: string }) => ({
        fetch: async (input: string, init: RequestInit = {}) => {
          expect(new URL(input).pathname).toBe('/revoke-device');
          const push = { name: id.name, deviceId: (JSON.parse(String(init.body)) as { deviceId: string | null }).deviceId };
          pushes.push(push);
          return new Response(JSON.stringify(directory.answer(push)), { status: 200 });
        },
      }),
    } as unknown as DurableObjectNamespace,
  };
  return directory;
}

const down = () => {
  throw new Error('connect unavailable');
};

async function setup(directory = fakeDirectory(), overrides: Partial<Env> = {}) {
  const env = makeEnv({ DIRECTORY: directory.ns, ...overrides });
  const deps = makeDeps({ now: NOW });
  const rc = makeRc({ env, deps });
  await addUser(env, 'u-1', 101);
  return { env, deps, rc, directory };
}

async function addUser(env: Env, userId: string, githubId: number) {
  await env.DB.prepare('INSERT INTO users (user_id, github_id, github_login, created_at) VALUES (?, ?, ?, ?)')
    .bind(userId, githubId, `user${githubId}`, NOW).run();
}

/** A device revoked before this change: no directory_forgotten_at. */
async function addRevoked(env: Env, deviceId: string, userId = 'u-1', revokedAt = NOW - HOUR, revokedBy = 'user') {
  await env.DB.prepare(
    `INSERT INTO devices (device_id, user_id, token_hash, platform, label, environment_id, created_at, revoked_at, revoked_by)
     VALUES (?, ?, ?, 'ios-arm64', 'phone', ?, 1, ?, ?)`,
  ).bind(deviceId, userId, `hash-${deviceId}`, ENV_A, revokedAt, revokedBy).run();
}

const forgottenAt = async (env: Env, deviceId: string) =>
  (await dbOf(env).prepare('SELECT directory_forgotten_at AS at FROM devices WHERE device_id = ?').bind(deviceId).first<{ at: number | null }>())?.at;

describe('a revoke records the directory confirmation (PAN-7699)', () => {
  it('marks the device when the directory answers with a number in forgotten', async () => {
    const { env, rc } = await setup();
    const device = await mintDevice(rc, 'u-1', 'ios-arm64', ENV_A);
    await revokeDevice(rc, 'u-1', device.deviceId);
    expect(await forgottenAt(env, device.deviceId)).toBe(NOW);
  });

  it('leaves the device unmarked, with one push, when the directory only answers closed', async () => {
    const { env, rc, directory } = await setup(fakeDirectory(() => ({ closed: 1 })));
    const device = await mintDevice(rc, 'u-1', 'ios-arm64', ENV_A);
    await revokeDevice(rc, 'u-1', device.deviceId);
    expect(await forgottenAt(env, device.deviceId)).toBeNull();
    expect(directory.pushes).toHaveLength(1);
  });

  it('keeps a failed push unmarked, and the next maintenance run pushes and marks it', async () => {
    const { env, deps, rc, directory } = await setup(fakeDirectory(down));
    const device = await mintDevice(rc, 'u-1', 'ios-arm64', ENV_A);
    await revokeDevice(rc, 'u-1', device.deviceId);
    expect(await forgottenAt(env, device.deviceId)).toBeNull();

    directory.answer = () => ({ closed: 0, forgotten: 1 });
    directory.pushes.length = 0;
    deps.clock.advance(HOUR);
    expect((await runMaintenance(env, deps)).directoryForgotten).toBe(1);
    expect(directory.pushes).toEqual([{ name: 'u-1', deviceId: device.deviceId }]);
    expect(await forgottenAt(env, device.deviceId)).toBe(NOW + HOUR);
  });

  it.each([
    ['revokeAllForUser', (rc: ReturnType<typeof makeRc>) => revokeAllForUser(rc, 'u-1', 'operator')],
    ['the operator grant revoke', (rc: ReturnType<typeof makeRc>) => revokeGrant(rc, 101)],
  ])('marks every revoked device of the account after %s', async (_name, revoke) => {
    const { env, rc, directory } = await setup();
    const first = await mintDevice(rc, 'u-1', 'linux-x64', ENV_A);
    const second = await mintDevice(rc, 'u-1', 'linux-x64', ENV_B);
    await revoke(rc);
    expect(directory.pushes).toEqual([{ name: 'u-1', deviceId: null }]);
    expect(await forgottenAt(env, first.deviceId)).toBe(NOW);
    expect(await forgottenAt(env, second.deviceId)).toBe(NOW);
  });

  it('pushes /revoke-device for the calling device on DELETE /v1/devices/<own id>, the offline sign-out', async () => {
    const { env, deps, rc, directory } = await setup();
    await env.DB.prepare(`INSERT INTO grants (github_id, github_login, entitlement, granted_at, granted_via) VALUES (101, 'user101', 'tester', ?, 'admin-add')`)
      .bind(NOW).run();
    const device = await mintDevice(rc, 'u-1', 'ios-arm64', ENV_A);
    const res = await call('DELETE', `/v1/devices/${device.deviceId}`, { env, deps, headers: { Authorization: `Bearer ${device.token}` } });
    expect(res.status).toBe(204);
    expect(directory.pushes).toEqual([{ name: 'u-1', deviceId: device.deviceId }]);
  });
});

describe('hourly maintenance forgets revoked devices (PAN-7699)', () => {
  it('pushes a device that was revoked before the change, once', async () => {
    const { env, deps, directory } = await setup();
    await addRevoked(env, 'd-old');
    expect((await runMaintenance(env, deps)).directoryForgotten).toBe(1);
    expect(await forgottenAt(env, 'd-old')).toBe(NOW);
    expect((await runMaintenance(env, deps)).directoryForgotten).toBe(0);
    expect(directory.pushes).toEqual([{ name: 'u-1', deviceId: 'd-old' }]);
  });

  it('pushes 25 devices a run, oldest revocation first, and leaves the 26th for the next', async () => {
    const { env, deps, directory } = await setup();
    for (let n = 0; n < 26; n++) await addRevoked(env, `d-${String(n).padStart(2, '0')}`, 'u-1', NOW - HOUR - (26 - n));
    expect((await runMaintenance(env, deps)).directoryForgotten).toBe(25);
    expect(directory.pushes).toHaveLength(25);
    expect(await forgottenAt(env, 'd-25')).toBeNull();
    expect((await runMaintenance(env, deps)).directoryForgotten).toBe(1);
    expect(directory.pushes).toHaveLength(26);
    expect(await forgottenAt(env, 'd-25')).toBe(NOW);
  });

  it('goes on after one failing account, with one push each', async () => {
    const { env, deps, directory } = await setup(fakeDirectory((push) => (push.name === 'u-1' ? down() : { closed: 0, forgotten: 0 })));
    await addUser(env, 'u-2', 102);
    await addRevoked(env, 'd-failing', 'u-1', NOW - 2 * HOUR);
    await addRevoked(env, 'd-fine', 'u-2');
    expect((await runMaintenance(env, deps)).directoryForgotten).toBe(1);
    expect(directory.pushes).toEqual([{ name: 'u-1', deviceId: 'd-failing' }, { name: 'u-2', deviceId: 'd-fine' }]);
    expect(await forgottenAt(env, 'd-failing')).toBeNull();
    expect(await forgottenAt(env, 'd-fine')).toBe(NOW);
  });

  it('leaves the devices of an account deletion to the deletion job', async () => {
    const { env, deps, directory } = await setup();
    await addRevoked(env, 'd-deleted', 'u-1', NOW - HOUR, 'account-deletion');
    expect((await runMaintenance(env, deps)).directoryForgotten).toBe(0);
    expect(directory.pushes).toEqual([]);
  });

  it('does not stop the purges when forgetting revoked devices fails', async () => {
    const { env, deps } = await setup();
    // The state of a Worker deployed before migration 0015.
    await env.DB.prepare('ALTER TABLE devices DROP COLUMN directory_forgotten_at').run();
    await env.DB.prepare("INSERT INTO rate_limits (bucket, client_hash, window_start, count) VALUES ('retired-bucket', 'old', 0, 1)").run();
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});

    const report = await runMaintenance(env, deps);

    expect(report.directoryForgotten).toBe(0);
    expect(report.purged.rate_limits).toBe(1);
    expect(log).toHaveBeenCalledTimes(1);
    log.mockRestore();
  });

  it('pushes nothing without a DIRECTORY binding', async () => {
    const { env, deps } = await setup(fakeDirectory(), { DIRECTORY: undefined });
    await addRevoked(env, 'd-old');
    expect((await runMaintenance(env, deps)).directoryForgotten).toBe(0);
    expect(await forgottenAt(env, 'd-old')).toBeNull();
  });
});
