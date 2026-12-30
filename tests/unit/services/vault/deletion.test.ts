/** The vault goes with its account (PAN-4297 WI-3). */
import { describe, expect, it } from 'vitest';
import { b64, bytes, testWorker } from './helpers.ts';

const HOUR = 3_600_000;
const BATCH = '11111111-1111-4111-8111-111111111111';
const objectPath = (n: number) => `/v1/objects/${n.toString(16).padStart(40, '0')}`;
const refs = (count: number, over = {}) => ({ batchId: BATCH, part: 0, commit: true, ops: Array.from({ length: count }, (_, n) => ({ name: `r/${n}`, expected: null, value: b64('v') })), ...over });
const IN_PROGRESS = /vault deletion in progress/;

async function setup() {
  const t = testWorker();
  const token = t.addUser(1);
  for (const n of [1, 2, 3]) await t.request('PUT', objectPath(n), token, bytes('x'));
  await t.request('POST', '/v1/refs/batch', token, refs(5));
  await t.request('POST', '/v1/refs/batch', token, { ...refs(1), commit: false });
  await t.request('PUT', '/v1/keywrap', token, bytes('k'));
  return { ...t, token };
}

describe('deleteAccountData', () => {
  it('deletes every object and row, and can be repeated', async () => {
    const t = await setup();
    t.files.objects.set('u-10/x/y', bytes('of another account'));
    expect(await t.deleteAccount('u-1')).toEqual({ deleted: true });
    expect([...t.files.objects.keys()]).toEqual(['u-10/x/y']);
    expect(t.rows('u-1'), 'only the mark that the vault is closed').toEqual({ vault_meta: 1 });
    expect(await t.deleteAccount('u-1')).toEqual({ deleted: true });
  });

  it('answers for an account that never had a vault', async () => {
    expect(await testWorker().deleteAccount('u-7')).toEqual({ deleted: true });
  });

  it('throws until a large vault is empty; calls and the alarm both go on', async () => {
    const t = await setup();
    for (let n = 0; n < 45_000; n++) t.files.objects.set(`u-1/${n}/upload`, bytes(''));
    await expect(t.deleteAccount('u-1')).rejects.toThrow(IN_PROGRESS);
    expect(t.files.objects.size).toBe(25_003);
    expect(t.storages.get('u-1')!.alarmAt).toBe(t.deps.now());
    await t.alarm('u-1');
    expect(t.files.objects.size).toBe(5_003);
    expect(t.rows('u-1')).toMatchObject({ vault_refs: 5, vault_objects: 3 });
    expect(await t.deleteAccount('u-1')).toEqual({ deleted: true });
    expect(t.files.objects.size).toBe(0);
    expect(t.rows('u-1')).toEqual({ vault_meta: 1 });
  });

  it('goes on after R2 has failed', async () => {
    const t = await setup();
    const { delete: remove } = t.files.bucket;
    t.files.bucket.delete = async () => {
      throw new Error('R2 is down');
    };
    await expect(t.deleteAccount('u-1')).rejects.toThrow('R2 is down');
    await t.alarm('u-1');
    expect(t.storages.get('u-1')!.alarmAt, 'the alarm waits a minute').toBe(t.deps.now() + 60_000);
    expect(t.rows('u-1')).toMatchObject({ vault_objects: 3 });
    t.files.bucket.delete = remove;
    await t.alarm('u-1');
    expect(t.rows('u-1')).toEqual({ vault_meta: 1 });
  });

  it('closes the vault at once, also between two pages', async () => {
    const t = await setup();
    for (let n = 0; n < 20_000; n++) t.files.objects.set(`u-1/${n}/upload`, bytes(''));
    await expect(t.deleteAccount('u-1')).rejects.toThrow(IN_PROGRESS);
    const before = t.rows('u-1');
    const answers = [
      await t.request('GET', '/v1/vault', t.token),
      await t.request('GET', '/v1/refs', t.token),
      await t.request('GET', '/v1/keywrap', t.token),
      await t.request('GET', objectPath(1), t.token),
      await t.request('PUT', objectPath(9), t.token, bytes('x')),
      await t.request('PUT', '/v1/keywrap', t.token, bytes('x')),
      await t.request('POST', '/v1/refs/batch', t.token, { ...refs(1), batchId: '22222222-2222-4222-8222-222222222222', ops: [{ name: 'r/9', expected: null, value: b64('v') }] }),
    ];
    for (const res of answers) expect([res.status, res.headers.get('Retry-After'), await res.json()]).toEqual([503, '60', { error: 'vault_closed' }]);
    expect(t.rows('u-1')).toEqual(before);
  });

  it('refuses the commit of an upload that was running, and its key goes', async () => {
    const t = await setup();
    let release = () => {};
    const gate = new Promise<void>((resolve) => (release = resolve));
    t.files.beforePut = () => gate;
    const upload = t.request('PUT', objectPath(9), t.token, bytes('late'));
    while (t.files.calls.filter((call) => call.startsWith('put')).length < 4) await new Promise((resolve) => setImmediate(resolve));
    expect(await t.deleteAccount('u-1')).toEqual({ deleted: true });
    release();
    expect((await upload).status).toBe(409);
    expect(t.files.objects.size).toBe(0);
    expect(t.rows('u-1')).toEqual({ vault_meta: 1 });
  });

  it('writes nothing for a request that was already past its first check', async () => {
    const t = testWorker();
    const tokens = [1, 2, 3].map((n) => t.addUser(n, { userId: 'u-1' }));
    for (const n of [0, 1]) await t.request('PUT', objectPath(n), tokens[n]!, bytes('x'));
    // The third machine waits for the account service while the vault is deleted.
    let answer = () => {};
    let asked = () => {};
    const waiting = new Promise<void>((resolve) => (asked = resolve));
    t.env.ACCOUNT.deviceStatus = () => {
      asked();
      return new Promise((resolve) => (answer = () => resolve({ active: false, reason: 'device_revoked' })));
    };
    const running = t.request('POST', '/v1/refs/batch', tokens[2]!, refs(1));
    await waiting;
    expect(await t.deleteAccount('u-1')).toEqual({ deleted: true });
    for (let device = 0; device < 2; device++) {
      answer();
      await new Promise((resolve) => setImmediate(resolve));
    }
    expect((await running).status).toBe(503);
    expect(t.rows('u-1')).toEqual({ vault_meta: 1 });
  });

  it('an hour later the alarm deletes the mark too, with a key that arrived late', async () => {
    const t = await setup();
    await t.deleteAccount('u-1');
    t.files.objects.set('u-1/late/upload', bytes('x'));
    expect(t.storages.get('u-1')!.alarmAt).toBe(t.deps.now() + HOUR);
    t.deps.advance(HOUR);
    await t.alarm('u-1');
    expect(t.files.objects.size).toBe(0);
    expect(t.rows('u-1')).toEqual({});
    expect(t.storages.get('u-1')!.alarmAt).toBeNull();
    expect(await t.deleteAccount('u-1'), 'and the job may still ask').toEqual({ deleted: true });
  });
});
