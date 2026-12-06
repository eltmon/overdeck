import { describe, expect, it } from 'vitest';
import {
  decryptToken,
  encryptToken,
  parseTokenKeys,
  TokenDecryptError,
  type TokenKeySet,
} from '../../../../services/connect/src/integrations/token-crypto.ts';

function keyB64(fill: number, length = 32): string {
  return Buffer.alloc(length, fill).toString('base64');
}

function keys(raw: string): TokenKeySet {
  const parsed = parseTokenKeys(raw);
  if (parsed === null) throw new Error(`test key set did not parse: ${raw}`);
  return parsed;
}

const AAD = 'linear:ws-1:access';
const TOKEN = 'lin_oauth_plaintext_access_token_value';

/** Flips one byte of the ciphertext part of a stored value. */
function tamper(stored: string): string {
  const [id, iv, ct] = stored.split('.') as [string, string, string];
  const bytes = Buffer.from(ct, 'base64');
  bytes[0] = (bytes[0] ?? 0) ^ 0x01;
  return `${id}.${iv}.${bytes.toString('base64')}`;
}

describe('token-crypto (PAN-6140 WI-3)', () => {
  it('round-trips a token under the first key and never stores the plaintext', async () => {
    const set = keys(`k1:${keyB64(1)}`);
    const stored = await encryptToken(set, TOKEN, AAD);
    expect(stored).toMatch(/^k1\.[A-Za-z0-9+/=]+\.[A-Za-z0-9+/=]+$/);
    expect(stored).not.toContain(TOKEN);
    expect(Buffer.from(stored.split('.')[2] ?? '', 'base64').toString('latin1')).not.toContain(TOKEN);
    expect(await decryptToken(set, stored, AAD)).toEqual({ plaintext: TOKEN, stale: false });
  });

  it('uses the injected randomBytes for a 12-byte IV', async () => {
    const set = keys(`k1:${keyB64(1)}`);
    const requested: number[] = [];
    const stored = await encryptToken(set, TOKEN, AAD, (n) => {
      requested.push(n);
      return new Uint8Array(n).fill(7);
    });
    expect(requested).toEqual([12]);
    expect(stored.split('.')[1]).toBe(Buffer.alloc(12, 7).toString('base64'));
  });

  it('throws TokenDecryptError when the AAD differs', async () => {
    const set = keys(`k1:${keyB64(1)}`);
    const stored = await encryptToken(set, TOKEN, AAD);
    await expect(decryptToken(set, stored, 'linear:ws-1:refresh')).rejects.toBeInstanceOf(TokenDecryptError);
    await expect(decryptToken(set, stored, 'linear:ws-2:access')).rejects.toBeInstanceOf(TokenDecryptError);
  });

  it('throws TokenDecryptError when one ciphertext byte is changed', async () => {
    const set = keys(`k1:${keyB64(1)}`);
    const stored = await encryptToken(set, TOKEN, AAD);
    await expect(decryptToken(set, tamper(stored), AAD)).rejects.toBeInstanceOf(TokenDecryptError);
  });

  it('throws TokenDecryptError for an unknown key id or a malformed value', async () => {
    const stored = await encryptToken(keys(`k1:${keyB64(1)}`), TOKEN, AAD);
    await expect(decryptToken(keys(`k2:${keyB64(2)}`), stored, AAD)).rejects.toBeInstanceOf(TokenDecryptError);
    const set = keys(`k1:${keyB64(1)}`);
    for (const bad of ['', 'k1', 'k1.abc', `k1.${keyB64(0, 11)}.AAAA`, `${stored}.extra`, 'k1.!!!!.AAAA']) {
      await expect(decryptToken(set, bad, AAD), bad).rejects.toBeInstanceOf(TokenDecryptError);
    }
  });

  it('decrypts a value from a rotated-out key with stale: true', async () => {
    const stored = await encryptToken(keys(`k2:${keyB64(2)},k1:${keyB64(1)}`), TOKEN, AAD);
    expect(stored.startsWith('k2.')).toBe(true);
    const rotated = keys(`k3:${keyB64(3)},k2:${keyB64(2)},k1:${keyB64(1)}`);
    expect(await decryptToken(rotated, stored, AAD)).toEqual({ plaintext: TOKEN, stale: true });
    const reEncrypted = await encryptToken(rotated, TOKEN, AAD);
    expect(reEncrypted.startsWith('k3.')).toBe(true);
    expect(await decryptToken(rotated, reEncrypted, AAD)).toEqual({ plaintext: TOKEN, stale: false });
  });

  it('parses a well-formed key set in order, trimming spaces around entries', () => {
    const set = parseTokenKeys(` k3:${keyB64(3)} , k2:${keyB64(2)}`);
    expect(set?.map((key) => key.id)).toEqual(['k3', 'k2']);
    expect(set?.[0].raw).toEqual(new Uint8Array(32).fill(3));
  });

  it('returns null for any malformed entry', () => {
    const good = `k1:${keyB64(1)}`;
    for (const raw of [
      '',
      ' ',
      `${good},`,
      `K1:${keyB64(1)}`,
      `k-1:${keyB64(1)}`,
      `${'a'.repeat(17)}:${keyB64(1)}`,
      `:${keyB64(1)}`,
      'k1',
      `k1:${keyB64(1, 31)}`,
      `k1:${keyB64(1, 33)}`,
      `k1:${keyB64(1).replace(/=+$/, '')}`,
      `k1:${keyB64(0xfb).replace(/\+/g, '-').replace(/\//g, '_')}`,
      `${good},k1:${keyB64(2)}`,
    ]) {
      expect(parseTokenKeys(raw), raw).toBeNull();
    }
  });
});
