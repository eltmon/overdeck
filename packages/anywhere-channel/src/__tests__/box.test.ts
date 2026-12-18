/** PAN-5022 WI-3: the authenticated prefs box the phone relays through the directory. */
import { describe, expect, it } from 'vitest';

import { boxTo, openBox } from '../box.js';
import { generateStaticKeyPair } from '../noise.js';

const MESSAGE = new TextEncoder().encode(JSON.stringify({ v: 1, revision: 3 }));

describe('boxTo / openBox', () => {
  it('round-trips and adds a 24-byte nonce and a 16-byte tag', () => {
    const machine = generateStaticKeyPair();
    const phone = generateStaticKeyPair();
    const boxed = boxTo(machine.publicKey, phone.secretKey, MESSAGE);
    expect(boxed.byteLength).toBe(MESSAGE.byteLength + 40);
    expect(openBox(boxed, phone.publicKey, machine.secretKey)).toEqual(MESSAGE);
  });

  it('uses a fresh random nonce for every box', () => {
    const machine = generateStaticKeyPair();
    const phone = generateStaticKeyPair();
    const a = boxTo(machine.publicKey, phone.secretKey, MESSAGE);
    const b = boxTo(machine.publicKey, phone.secretKey, MESSAGE);
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(false);
    expect(Buffer.from(a.subarray(0, 24)).equals(Buffer.from(b.subarray(0, 24)))).toBe(false);
  });

  it('throws for a key that is not 32 bytes', () => {
    const machine = generateStaticKeyPair();
    const phone = generateStaticKeyPair();
    expect(() => boxTo(new Uint8Array(31), phone.secretKey, MESSAGE)).toThrow(/32 bytes/);
    expect(() => boxTo(machine.publicKey, new Uint8Array(33), MESSAGE)).toThrow(/32 bytes/);
  });

  it('returns null for a tampered, truncated or foreign box without throwing', () => {
    const machine = generateStaticKeyPair();
    const phone = generateStaticKeyPair();
    const boxed = boxTo(machine.publicKey, phone.secretKey, MESSAGE);
    const flipped = Uint8Array.from(boxed);
    flipped[30] = (flipped[30] as number) ^ 0x01;
    expect(openBox(flipped, phone.publicKey, machine.secretKey)).toBeNull();
    expect(openBox(boxed.subarray(0, 39), phone.publicKey, machine.secretKey)).toBeNull();
    expect(openBox(boxed, generateStaticKeyPair().publicKey, machine.secretKey)).toBeNull();
  });
});
