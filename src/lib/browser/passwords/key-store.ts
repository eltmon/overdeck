/**
 * Where a platform keeps the saved-password master key (PAN-6046 PRD D-3): the shared shape of the
 * Linux, macOS and Windows key stores that `os-seal.ts` loads the key through.
 */

export const MASTER_KEY_BYTES = 32;

/** A key store's read. Only `absent` (no item at all) may lead to creating a key. */
export type KeyRead =
  | { readonly ok: true; readonly key: Buffer }
  | { readonly ok: false; readonly reason: 'absent' | 'locked' | 'unavailable' | 'unreadable' };

export type KeyWrite = { readonly ok: true } | { readonly ok: false; readonly reason: 'locked' | 'unavailable' };

/** One platform's place for the master key. */
export interface OsKeyStore {
  readonly read: () => Promise<KeyRead>;
  readonly write: (key: Buffer) => Promise<KeyWrite>;
}

/** Decodes a stored base64 key; null unless it is exactly 32 bytes. */
export const decodeMasterKey = (encoded: string): Buffer | null => {
  const trimmed = encoded.trim();
  const key = Buffer.from(trimmed, 'base64');
  return key.length === MASTER_KEY_BYTES && key.toString('base64') === trimmed ? key : null;
};
