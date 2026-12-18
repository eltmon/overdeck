/** PAN-5022 WI-9: the machine opens, authenticates and applies a relayed prefs box. */
import { createRequire } from 'node:module';
import { describe, expect, it, vi } from 'vitest';
import { boxTo } from '../../../../packages/anywhere-channel/src/box.ts';
import type { PublicAccessTokenRecord } from '../../../../src/lib/access-tokens.ts';
import type { MachineKeyPair } from '../../../../src/lib/anywhere/machine-key.ts';
import { applyRelayedPrefs, shouldAck, type RelayDeps } from '../../../../src/lib/push/phone-prefs-relay.ts';

interface Sodium {
  crypto_box_seed_keypair(pk: Buffer, sk: Buffer, seed: Buffer): void;
}
const sodium = createRequire(import.meta.url)('sodium-native') as Sodium;

function fixedKeyPair(fill: number): MachineKeyPair {
  const publicKey = Buffer.alloc(32);
  const secretKey = Buffer.alloc(32);
  sodium.crypto_box_seed_keypair(publicKey, secretKey, Buffer.alloc(32, fill));
  return { publicKey, secretKey };
}

const CLIENT_ID = '11111111-1111-4111-8111-111111111111';
const OTHER_CLIENT = '22222222-2222-4222-8222-222222222222';
const ENV_ID = '33333333-3333-4333-8333-333333333333';
const OTHER_ENV = '44444444-4444-4444-8444-444444444444';
const PREFS = { v: 1 as const, pause: { until: null }, muted: ['failed' as const] };

const machine = fixedKeyPair(1);
const phone = fixedKeyPair(2);
const stranger = fixedKeyPair(3);

function record(over: Partial<PublicAccessTokenRecord> = {}): PublicAccessTokenRecord {
  return {
    id: 'tok-phone-1',
    name: 'phone:test',
    kind: 'phone',
    scopes: ['read:state', 'tell'],
    clientId: CLIENT_ID,
    phoneKey: phone.publicKey.toString('hex'),
    createdAt: '2026-12-18T00:00:00.000Z',
    ...over,
  } as PublicAccessTokenRecord;
}

function box(plain: Record<string, unknown>, from: MachineKeyPair = phone): string {
  const bytes = new TextEncoder().encode(JSON.stringify(plain));
  return Buffer.from(boxTo(machine.publicKey, from.secretKey, bytes)).toString('base64');
}

const plaintext = (over: Record<string, unknown> = {}) => ({ v: 1, clientId: CLIENT_ID, environmentId: ENV_ID, revision: 4, prefs: PREFS, ...over });

function deps(over: Partial<RelayDeps> = {}): RelayDeps & { store: ReturnType<typeof vi.fn> } {
  const store = vi.fn(async () => 'stored' as const);
  return {
    keyPair: async () => machine,
    environmentId: async () => ENV_ID,
    refreshTokens: async () => undefined,
    activePhones: () => [record({ id: 'tok-other', clientId: OTHER_CLIENT, phoneKey: stranger.publicKey.toString('hex') }), record()],
    store,
    ...over,
  } as RelayDeps & { store: ReturnType<typeof vi.fn> };
}

describe('applyRelayedPrefs (PAN-5022 D-3, D-4)', () => {
  it('stores a box from an active phone record holding tell, with its token id and revision', async () => {
    const d = deps();
    const outcome = await applyRelayedPrefs({ clientId: CLIENT_ID, box: box(plaintext()) }, d);
    expect(outcome).toEqual({ kind: 'stored' });
    expect(d.store).toHaveBeenCalledWith(CLIENT_ID, PREFS, { tokenId: 'tok-phone-1', revision: 4 });
  });

  it('rejects a box from a key no active record holds as unknown_sender and stores nothing', async () => {
    const d = deps();
    expect(await applyRelayedPrefs({ clientId: CLIENT_ID, box: box(plaintext(), stranger) }, d)).toEqual({ kind: 'rejected', reason: 'unknown_sender' });
    expect(d.store).not.toHaveBeenCalled();
  });

  it('rejects a box from a revoked record (absent from the active list) as unknown_sender', async () => {
    const d = deps({ activePhones: () => [] });
    expect(await applyRelayedPrefs({ clientId: CLIENT_ID, box: box(plaintext()) }, d)).toEqual({ kind: 'rejected', reason: 'unknown_sender' });
    expect(d.store).not.toHaveBeenCalled();
  });

  it('only tries records of the frame clientId', async () => {
    const d = deps({ activePhones: () => [record({ clientId: OTHER_CLIENT })] });
    expect(await applyRelayedPrefs({ clientId: CLIENT_ID, box: box(plaintext()) }, d)).toEqual({ kind: 'rejected', reason: 'unknown_sender' });
  });

  it.each([
    ['plaintext for another machine', plaintext({ environmentId: OTHER_ENV }), 'wrong_machine'],
    ['another clientId inside', plaintext({ clientId: OTHER_CLIENT }), 'wrong_client'],
    ['an invalid plaintext', plaintext({ revision: 0 }), 'bad_plaintext'],
  ] as const)('rejects %s', async (_name, plain, reason) => {
    const d = deps();
    expect(await applyRelayedPrefs({ clientId: CLIENT_ID, box: box(plain) }, d)).toEqual({ kind: 'rejected', reason });
    expect(d.store).not.toHaveBeenCalled();
  });

  it('rejects a record without tell as no_scope', async () => {
    const d = deps({ activePhones: () => [record({ scopes: ['read:state'] })] });
    expect(await applyRelayedPrefs({ clientId: CLIENT_ID, box: box(plaintext()) }, d)).toEqual({ kind: 'rejected', reason: 'no_scope' });
    expect(d.store).not.toHaveBeenCalled();
  });

  it('rejects a box that is not canonical base64 as bad_box', async () => {
    const d = deps();
    expect(await applyRelayedPrefs({ clientId: CLIENT_ID, box: 'not base64!' }, d)).toEqual({ kind: 'rejected', reason: 'bad_box' });
    expect(await applyRelayedPrefs({ clientId: CLIENT_ID, box: '' }, d)).toEqual({ kind: 'rejected', reason: 'bad_box' });
  });

  it('reports a store that throws as failed, which is not acknowledged', async () => {
    const d = deps({ store: vi.fn(async () => { throw new Error('disk full'); }) });
    const outcome = await applyRelayedPrefs({ clientId: CLIENT_ID, box: box(plaintext()) }, d);
    expect(outcome).toEqual({ kind: 'failed', reason: 'disk full' });
    expect(shouldAck(outcome)).toBe(false);
  });

  it('reports a token reload or key failure as failed', async () => {
    const reload = deps({ refreshTokens: async () => { throw new Error('reload'); } });
    expect(await applyRelayedPrefs({ clientId: CLIENT_ID, box: box(plaintext()) }, reload)).toEqual({ kind: 'failed', reason: 'reload' });
    const key = deps({ keyPair: async () => { throw new Error('no key'); } });
    expect(await applyRelayedPrefs({ clientId: CLIENT_ID, box: box(plaintext()) }, key)).toEqual({ kind: 'failed', reason: 'no key' });
  });

  it('acknowledges stored, stale and rejected outcomes', async () => {
    const d = deps({ store: vi.fn(async () => 'stale' as const) });
    const stale = await applyRelayedPrefs({ clientId: CLIENT_ID, box: box(plaintext()) }, d);
    expect(stale).toEqual({ kind: 'stale' });
    expect(shouldAck(stale)).toBe(true);
    expect(shouldAck({ kind: 'stored' })).toBe(true);
    expect(shouldAck({ kind: 'rejected', reason: 'no_scope' })).toBe(true);
  });
});
