/** PAN-5022 WI-3: a prefs box the phone makes with `boxTo` opens on the machine with `openBoxFrom`. */
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { boxTo } from '../../../../packages/anywhere-channel/src/box.ts';
import { openBoxFrom } from '../../../../src/lib/anywhere/sealed-box.ts';
import type { MachineKeyPair } from '../../../../src/lib/anywhere/machine-key.ts';

interface Sodium {
  crypto_box_seed_keypair(pk: Buffer, sk: Buffer, seed: Buffer): void;
}
const sodium = createRequire(import.meta.url)('sodium-native') as Sodium;

/** A fixed 32-byte X25519 key pair from a one-byte seed fill. */
function fixedKeyPair(fill: number): MachineKeyPair {
  const publicKey = Buffer.alloc(32);
  const secretKey = Buffer.alloc(32);
  sodium.crypto_box_seed_keypair(publicKey, secretKey, Buffer.alloc(32, fill));
  return { publicKey, secretKey };
}

const MESSAGE = Buffer.from(
  JSON.stringify({
    v: 1,
    clientId: '00000000-0000-4000-8000-0000000000aa',
    environmentId: '11111111-2222-4333-9444-555555555555',
    revision: 3,
    prefs: { v: 1, pause: { until: null }, muted: [] },
  }),
);

describe('prefs box interop (PAN-5022 WI-3)', () => {
  const machine = fixedKeyPair(7);
  const phone = fixedKeyPair(8);

  it('opens on the machine what the phone boxed, and adds exactly 40 bytes', () => {
    const boxed = Buffer.from(boxTo(machine.publicKey, phone.secretKey, MESSAGE));
    expect(boxed.byteLength).toBe(MESSAGE.byteLength + 40);
    expect(openBoxFrom(boxed, phone.publicKey, machine)).toEqual(MESSAGE);
  });

  it('returns null for a flipped byte at 0, 23, 24 or the last index, and never throws', () => {
    const boxed = Buffer.from(boxTo(machine.publicKey, phone.secretKey, MESSAGE));
    for (const index of [0, 23, 24, boxed.byteLength - 1]) {
      const flipped = Buffer.from(boxed);
      flipped[index] = (flipped[index] as number) ^ 0x01;
      expect(openBoxFrom(flipped, phone.publicKey, machine)).toBeNull();
    }
  });

  it('returns null for another sender key or a 10-byte buffer', () => {
    const boxed = Buffer.from(boxTo(machine.publicKey, phone.secretKey, MESSAGE));
    expect(openBoxFrom(boxed, fixedKeyPair(9).publicKey, machine)).toBeNull();
    expect(openBoxFrom(Buffer.alloc(10), phone.publicKey, machine)).toBeNull();
    expect(openBoxFrom(boxed, phone.publicKey, fixedKeyPair(9))).toBeNull();
  });
});
