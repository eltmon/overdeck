import { createDecipheriv, createDiffieHellman, createHmac, getDiffieHellman, hkdfSync, type DiffieHellman } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';

import { createSecretSession, type SecretSession } from '../secret-session.js';

// PAN-7803: the encrypted session of the Secret Service.
const TEXT = Buffer.from('fixture-é');

/** Two sides that can use their session: one pair in 256 cannot, and no test here depends on chance. */
function usablePair(): [SecretSession, SecretSession] {
  for (;;) {
    const [ours, theirs] = [createSecretSession(), createSecretSession()];
    if (ours.cipherWith(theirs.publicKey)) return [ours, theirs];
  }
}

describe('createSecretSession', () => {
  it('gives both sides one key, and each secret its own parameters', () => {
    const [ours, theirs] = usablePair();
    const [here, there] = [ours.cipherWith(theirs.publicKey)!, theirs.cipherWith(ours.publicKey)!];
    const first = here.encrypt(TEXT);
    const second = here.encrypt(TEXT);
    expect(there.decrypt(first.parameters, first.value)).toEqual(TEXT);
    expect(first.value.includes(TEXT)).toBe(false);
    expect(first.value.equals(second.value)).toBe(false);
  });

  it('refuses a shared number that starts with a zero byte, because keyrings count it differently', () => {
    let ours = createSecretSession();
    while (ours.publicKey[0] === 0) ours = createSecretSession();
    const numberOf = (bytes: Buffer) => BigInt(`0x${bytes.toString('hex')}`);
    const bytesOf = (number: bigint) => Buffer.from(number.toString(16).padStart(256, '0'), 'hex');
    const prime = numberOf(getDiffieHellman('modp2').getPrime());
    const base = numberOf(ours.publicKey);
    // The secret exponents 1, 2, 3 and so on, until the shared number starts with a zero byte: one in 256.
    let [theirs, shared, before] = [2n, base, 2n];
    while (shared >> 1016n !== 0n) [before, theirs, shared] = [theirs, (theirs * 2n) % prime, (shared * base) % prime];
    expect(ours.cipherWith(bytesOf(theirs))).toBeNull();
    // The one before, by hand: HKDF-SHA256 extracts with an empty salt and expands with an empty info.
    const inverse = (value: bigint) => { let [result, power, left] = [1n, value, prime - 2n]; while (left > 0n) { if (left & 1n) result = (result * power) % prime; power = (power * power) % prime; left >>= 1n; } return result; };
    const extracted = createHmac('sha256', Buffer.alloc(32)).update(bytesOf((shared * inverse(base)) % prime)).digest();
    const key = createHmac('sha256', extracted).update(Buffer.from([1])).digest().subarray(0, 16);
    const { parameters, value } = ours.cipherWith(bytesOf(before))!.encrypt(TEXT);
    const decipher = createDecipheriv('aes-128-cbc', key, parameters);
    expect(Buffer.concat([decipher.update(value), decipher.final()])).toEqual(TEXT);
  });

  it('uses group 2 as Node knows it by name', () => {
    const named = getDiffieHellman('modp2');
    named.generateKeys();
    const ours = createSecretSession();
    const cipher = ours.cipherWith(named.getPublicKey());
    const shared = named.computeSecret(ours.publicKey);
    // One in 256 starts with a zero byte, and then there is no cipher.
    expect(cipher === null).toBe(shared.length < 128 || shared[0] === 0);
    if (cipher === null) return;
    const { parameters, value } = cipher.encrypt(TEXT);
    const decipher = createDecipheriv('aes-128-cbc', Buffer.from(hkdfSync('sha256', shared, '', '', 16)), parameters);
    expect(Buffer.concat([decipher.update(value), decipher.final()])).toEqual(TEXT);
  });

  it('gives a public key as long as the group, also when its number starts with a zero byte, or KWallet refuses it', () => {
    const short = Buffer.alloc(127, 7);
    const generateKeys = vi.spyOn(Object.getPrototypeOf(createDiffieHellman(getDiffieHellman('modp2').getPrime(), 2)) as DiffieHellman, 'generateKeys').mockReturnValueOnce(short as never);
    expect(createSecretSession().publicKey).toEqual(Buffer.concat([Buffer.alloc(1), short]));
    generateKeys.mockRestore();
  });

  it('takes a public key with a zero byte before it, as KWallet sends it', () => {
    const [ours, theirs] = usablePair();
    const { parameters, value } = theirs.cipherWith(ours.publicKey)!.encrypt(TEXT);
    expect(ours.cipherWith(Buffer.concat([Buffer.alloc(1), theirs.publicKey]))!.decrypt(parameters, value)).toEqual(TEXT);
  });

  it('refuses a public key that makes the shared number known, or that is no such key', () => {
    const { cipherWith } = createSecretSession();
    const prime = getDiffieHellman('modp2').getPrime();
    const beforePrime = Buffer.from(prime);
    beforePrime[127]! -= 1;
    for (const key of [Buffer.alloc(0), Buffer.alloc(128), Buffer.from([1]), beforePrime, prime, Buffer.alloc(128, 0xff), Buffer.alloc(129, 1), Buffer.concat([Buffer.alloc(200), Buffer.from([2]), Buffer.alloc(100)])]) {
      expect(cipherWith(key)).toBeNull();
    }
  });

  it('answers null for what it cannot decrypt', () => {
    const [ours, theirs] = usablePair();
    const cipher = ours.cipherWith(theirs.publicKey)!;
    const { parameters, value } = cipher.encrypt(TEXT);
    expect(cipher.decrypt(parameters.subarray(1), value)).toBeNull();
    expect(cipher.decrypt(parameters, value.subarray(1))).toBeNull();
    expect(cipher.decrypt(parameters, Buffer.alloc(0))).toBeNull();
  });
});
