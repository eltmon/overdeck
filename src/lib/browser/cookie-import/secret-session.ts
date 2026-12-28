/**
 * The two kinds of session of the Secret Service (PAN-7803). Encrypted, so that no secret crosses the bus as it is:
 * Diffie-Hellman in the 1024-bit group 2, HKDF-SHA256 and AES-128-CBC, as its specification names them. And plain,
 * for a keyring that says it cannot encrypt, such as KWallet without its libqca-ossl plugin.
 */
import { createCipheriv, createDecipheriv, getDiffieHellman, hkdfSync, randomBytes } from 'node:crypto';

export const SESSION_ALGORITHM = 'dh-ietf1024-sha256-aes128-cbc-pkcs7';
const GROUP_BYTES = 128;
const MAX_PUBLIC_KEY_BYTES = 256;
const IV_BYTES = 16;

export const PLAIN_ALGORITHM = 'plain';
export const plainCipher: SecretCipher = {
  encrypt: (secret) => ({ parameters: Buffer.alloc(0), value: secret }),
  decrypt: (_parameters, value) => Buffer.from(value),
};

export interface SecretCipher {
  readonly encrypt: (secret: Buffer) => { readonly parameters: Buffer; readonly value: Buffer };
  /** Null when it cannot be read with this session. */
  readonly decrypt: (parameters: Uint8Array, value: Uint8Array) => Buffer | null;
}

export interface SecretSession {
  readonly publicKey: Buffer;
  /** Null when the key of the other side is not a usable one, or when both sides may count the shared number differently. */
  readonly cipherWith: (otherPublicKey: Uint8Array) => SecretCipher | null;
}

const bigIntOf = (bytes: Uint8Array): bigint => BigInt(`0x0${Buffer.from(bytes).toString('hex')}`);

export function createSecretSession(): SecretSession {
  const group = getDiffieHellman('modp2');
  const number = group.generateKeys();
  // Node leaves out a zero byte at its start, and KWallet refuses a key that is shorter than the group.
  const publicKey = Buffer.concat([Buffer.alloc(GROUP_BYTES - number.length), number]);
  const prime = bigIntOf(group.getPrime());
  return {
    publicKey,
    cipherWith(otherPublicKey) {
      // KWallet writes a zero byte before a number whose first bit is set, so the length says nothing.
      if (otherPublicKey.length > MAX_PUBLIC_KEY_BYTES) return null;
      const other = bigIntOf(otherPublicKey);
      if (other <= 1n || other >= prime - 1n) return null;
      const shared = group.computeSecret(otherPublicKey);
      // One in 256 starts with a zero byte. GNOME Keyring counts it, KWallet leaves it out.
      if (shared[0] === 0) return null;
      const key = Buffer.from(hkdfSync('sha256', shared, Buffer.alloc(0), Buffer.alloc(0), 16));
      return {
        encrypt(secret) {
          const parameters = randomBytes(IV_BYTES);
          const cipher = createCipheriv('aes-128-cbc', key, parameters);
          return { parameters, value: Buffer.concat([cipher.update(secret), cipher.final()]) };
        },
        decrypt(parameters, value) {
          if (parameters.length !== IV_BYTES || value.length === 0) return null;
          try {
            const decipher = createDecipheriv('aes-128-cbc', key, parameters);
            return Buffer.concat([decipher.update(value), decipher.final()]);
          } catch {
            return null;
          }
        },
      };
    },
  };
}
