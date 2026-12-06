/**
 * Token custody for the integration intake (PRD PAN-6140 WI-3, D-6140-16). Web APIs only.
 *
 * Provider access and refresh tokens are stored only as AES-256-GCM ciphertext. The Worker secret
 * `INTEGRATION_TOKEN_KEYS` is `<id>:<base64 32-byte key>[,<id>:<base64 key>…]`: the first entry
 * encrypts and every entry decrypts, so a key rotates by putting the new one first. A stored value
 * is `<keyId>.<base64 iv>.<base64 ciphertext>`; the caller's AAD (for instance
 * `linear:<workspaceId>:access`) binds it to one install and one token kind.
 */

const KEY_ID_RE = /^[a-z0-9]{1,16}$/;
const BASE64_RE = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const KEY_BYTES = 32;
const IV_BYTES = 12;

export interface TokenKey {
  readonly id: string;
  readonly raw: Uint8Array;
}

/** Non-empty; the first key encrypts. */
export type TokenKeySet = readonly [TokenKey, ...TokenKey[]];

/** An unknown key id, a malformed stored value, or a failed authentication tag. */
export class TokenDecryptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'TokenDecryptError';
  }
}

/** The key set, or null when any entry is malformed or two entries share an id. */
export function parseTokenKeys(raw: string): TokenKeySet | null {
  const keys: TokenKey[] = [];
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    const colon = trimmed.indexOf(':');
    if (colon < 0) return null;
    const id = trimmed.slice(0, colon);
    if (!KEY_ID_RE.test(id) || keys.some((key) => key.id === id)) return null;
    const bytes = strictBase64(trimmed.slice(colon + 1));
    if (bytes === null || bytes.length !== KEY_BYTES) return null;
    keys.push({ id, raw: bytes });
  }
  const [first, ...rest] = keys;
  return first === undefined ? null : [first, ...rest];
}

/** Encrypts under the first key with a fresh 12-byte IV: `<keyId>.<base64 iv>.<base64 ciphertext>`. */
export async function encryptToken(
  keys: TokenKeySet,
  plaintext: string,
  aad: string,
  randomBytes: (n: number) => Uint8Array = (n) => crypto.getRandomValues(new Uint8Array(n)),
): Promise<string> {
  const [key] = keys;
  const iv = randomBytes(IV_BYTES);
  const ciphertext = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) },
    await importKey(key),
    new TextEncoder().encode(plaintext),
  );
  return `${key.id}.${toBase64(iv)}.${toBase64(new Uint8Array(ciphertext))}`;
}

/** `stale` is true when the value was encrypted under a key other than the first: re-encrypt it. */
export async function decryptToken(keys: TokenKeySet, stored: string, aad: string): Promise<{ plaintext: string; stale: boolean }> {
  const parts = stored.split('.');
  if (parts.length !== 3) throw new TokenDecryptError('malformed token ciphertext');
  const [id, ivText, ciphertextText] = parts as [string, string, string];
  const key = keys.find((candidate) => candidate.id === id);
  if (key === undefined) throw new TokenDecryptError(`unknown token key id ${JSON.stringify(id)}`);
  const iv = strictBase64(ivText);
  const ciphertext = strictBase64(ciphertextText);
  if (iv === null || iv.length !== IV_BYTES || ciphertext === null) throw new TokenDecryptError('malformed token ciphertext');
  let plain: ArrayBuffer;
  try {
    plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv, additionalData: new TextEncoder().encode(aad) },
      await importKey(key),
      ciphertext,
    );
  } catch {
    throw new TokenDecryptError('token ciphertext failed authentication');
  }
  return { plaintext: new TextDecoder().decode(plain), stale: key.id !== keys[0].id };
}

function importKey(key: TokenKey): Promise<CryptoKey> {
  return crypto.subtle.importKey('raw', key.raw, 'AES-GCM', false, ['encrypt', 'decrypt']);
}

function toBase64(bytes: Uint8Array): string {
  let binary = '';
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary);
}

/** Padded standard base64 only; anything else (whitespace, base64url, bad padding) is null. */
function strictBase64(text: string): Uint8Array | null {
  if (text === '' || !BASE64_RE.test(text)) return null;
  const binary = atob(text);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i);
  return out;
}
