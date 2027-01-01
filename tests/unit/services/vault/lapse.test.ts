/** The end of a lapse: an idle vault above the free cap is deleted, and only then (PAN-4297 WI-3, D-10). */
import { describe, expect, it } from 'vitest';
import type { Entitlement } from '../../../../services/account/src/contract.ts';
import { FREE, MIB, NOW, b64, bytes, testWorker } from './helpers.ts';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const GIB = 1024 * MIB;
const PAID: Entitlement = { ...FREE, plan: 'anywhere', storageBytesCap: 100 * GIB, vaultMaxMachines: null };
const lapsed = (deletesAt: number): Entitlement => ({ ...FREE, lapse: { lapsedAt: deletesAt - 60 * DAY, graceEndsAt: deletesAt - 30 * DAY, deletesAt } });
const objectPath = (n: number) => `/v1/objects/${n.toString(16).padStart(40, '0')}`;
const header = { batchId: '11111111-1111-4111-8111-111111111111', part: 0, commit: true, ops: [{ name: 'h/header', expected: null, value: b64('h') }] };

/** A paid vault that holds `gib` GiB by its count. */
async function setup(gib = 3) {
  const t = testWorker();
  const token = t.addUser(1, { entitlement: PAID });
  await t.request('POST', '/v1/refs/batch', token, header);
  t.storages.get('u-1')!.db.prepare('UPDATE vault_meta SET object_bytes = ?').run(gib * GIB - 8 * 1024);
  await t.request('PUT', objectPath(1), token, bytes('x'));
  const wakeAt = () => t.storages.get('u-1')!.alarmAt;
  /** Lets the time pass until the alarm is due, with a Durable Object that has slept. */
  const wake = async () => {
    t.deps.advance(wakeAt()! - t.deps.now());
    t.sleep();
    t.env.VAULTS.get(t.env.VAULTS.idFromName('u-1'));
    await t.alarm('u-1');
  };
  /** Until the weekly check, past the alarm of the upload. */
  const wakeForCheck = async () => {
    await wake();
    await wake();
  };
  const isThere = () => t.files.objects.size === 1 && t.rows('u-1')['vault_refs'] === 1;
  const entitle = (entitlement: Entitlement) => t.addUser(1, { entitlement });
  return { ...t, token, wake, wakeForCheck, wakeAt, isThere, entitle };
}

describe('the lapse of a vault above 1 GiB', () => {
  it('ends in its deletion although no machine ever calls again, and the vault opens empty', async () => {
    const t = await setup();
    const { vaultId } = (await (await t.request('GET', '/v1/vault', t.token)).json()) as { vaultId: string };
    const deletesAt = NOW + 60 * DAY;
    t.entitle(lapsed(deletesAt));
    await t.wakeForCheck();
    expect(t.deps.now()).toBe(NOW + 7 * DAY);
    expect(t.wakeAt(), 'it wakes at the moment of the deletion').toBe(deletesAt);
    expect(t.isThere()).toBe(true);

    await t.wake();
    expect(t.files.objects.size).toBe(0);
    expect(t.rows('u-1')).toEqual({ vault_meta: 1 });
    expect(t.wakeAt()).toBeNull();

    const empty = await (await t.request('GET', '/v1/vault', t.token)).json();
    expect(empty).toMatchObject({ exists: false, vaultId: null, usedBytes: 0 });
    expect((await t.request('PUT', objectPath(1), t.token, bytes('x'))).status).toBe(201);
    const next = (await (await t.request('GET', '/v1/vault', t.token)).json()) as { vaultId: string };
    expect(next.vaultId).toEqual(expect.any(String));
    expect(next.vaultId).not.toBe(vaultId);
  });

  it('goes on in pages when the vault is large', async () => {
    const t = await setup();
    for (let n = 0; n < 25_000; n++) t.files.objects.set(`u-1/${n}/upload`, bytes(''));
    t.entitle(lapsed(NOW + DAY));
    await t.wakeForCheck();
    expect(t.files.objects.size).toBe(5_001);
    expect((await t.request('GET', '/v1/vault', t.token)).status, 'closed while it runs').toBe(503);
    await t.wake();
    expect(t.files.objects.size).toBe(0);
    expect((await t.request('GET', '/v1/vault', t.token)).status).toBe(200);
  });

  it('deletes nothing when the person has subscribed again', async () => {
    const t = await setup();
    t.entitle(lapsed(NOW + 60 * DAY));
    await t.wakeForCheck();
    t.entitle(PAID);
    await t.wake();
    expect(t.deps.now()).toBe(NOW + 60 * DAY);
    expect(t.isThere()).toBe(true);
    expect(t.wakeAt(), 'and it keeps looking').toBe(t.deps.now() + 7 * DAY);
  });

  it('deletes nothing without an answer of the account service and asks again in an hour', async () => {
    const t = await setup();
    t.entitle(lapsed(NOW + DAY));
    const { vaultEntitlement } = t.env.ACCOUNT;
    t.env.ACCOUNT.vaultEntitlement = async () => {
      throw new Error('no answer');
    };
    await t.wakeForCheck();
    expect(t.isThere()).toBe(true);
    expect(t.wakeAt()).toBe(t.deps.now() + HOUR);
    t.env.ACCOUNT.vaultEntitlement = vaultEntitlement;
    await t.wake();
    expect(t.files.objects.size).toBe(0);
  });

  it.each(['account_deleted', 'no_access'] as const)('deletes nothing for the answer %s', async (error) => {
    const t = await setup();
    t.env.ACCOUNT.vaultEntitlement = async () => ({ ok: false, error });
    await t.wakeForCheck();
    expect(t.isThere()).toBe(true);
    expect(t.wakeAt()).toBe(t.deps.now() + 7 * DAY);
  });

  it('deletes nothing when the vault fits into the cap that the account has now', async () => {
    const t = await setup();
    t.entitle({ ...lapsed(NOW + DAY), storageBytesCap: 5 * GIB });
    await t.wakeForCheck();
    expect(t.isThere()).toBe(true);
  });
});

describe('a vault of 1 GiB or less', () => {
  it('never asks and is never deleted', async () => {
    const t = await setup(1);
    t.entitle(lapsed(NOW - DAY));
    let asked = 0;
    t.env.ACCOUNT.vaultEntitlement = async () => {
      asked++;
      return { ok: true, entitlement: lapsed(NOW - DAY) };
    };
    await t.wake();
    expect(t.wakeAt()).toBeNull();
    expect(asked).toBe(0);
    expect(t.isThere()).toBe(true);
  });
});
