/**
 * macOS key store for the saved-password master key (PAN-6046 PRD D-3, CP-10.2): a generic password
 * in the login Keychain, service `overdeck-browser-passwords`, account `master-key-<homeTag>`.
 *
 * Read: `security find-generic-password -s <service> -a <account> -w` (30 s; exit 44 = no item,
 * 51 or 128 = the user denied or cancelled, as `readKeychainSecret` in chromium-keys.ts reads them).
 * Create: `security -i` with one `add-generic-password -U …` line on stdin, then stdin closes, so the
 * key never appears in any process's arguments. Unit-tested over an injected runner; a live run on
 * macOS is pending (CP-10.2). os-seal reads a new key back, so a create that silently fails answers
 * `noKeyStore` rather than losing the key.
 */
import { decodeMasterKey, type OsKeyStore } from './key-store.js';
import type { RunProcess } from './run-process.js';

export const KEYCHAIN_SERVICE = 'overdeck-browser-passwords';
export const KEYCHAIN_TIMEOUT_MS = 30_000;

export function darwinKeyStore(deps: { readonly homeTag: string; readonly run: RunProcess }): OsKeyStore {
  const account = `master-key-${deps.homeTag}`;
  return {
    read: async () => {
      let result;
      try {
        result = await deps.run(
          'security',
          ['find-generic-password', '-s', KEYCHAIN_SERVICE, '-a', account, '-w'],
          Buffer.alloc(0),
          KEYCHAIN_TIMEOUT_MS,
        );
      } catch {
        return { ok: false, reason: 'unavailable' };
      }
      if (result.code === 0) {
        const key = decodeMasterKey(result.stdout);
        return key ? { ok: true, key } : { ok: false, reason: 'unreadable' };
      }
      if (result.code === 44) return { ok: false, reason: 'absent' };
      // An unanswered approval dialog times out (null); 51 and 128 are a denial or a cancel.
      if (result.code === null || result.code === 51 || result.code === 128) return { ok: false, reason: 'locked' };
      return { ok: false, reason: 'unavailable' };
    },
    write: async (key) => {
      const command = `add-generic-password -U -s ${KEYCHAIN_SERVICE} -a ${account} -w ${key.toString('base64')}\n`;
      let result;
      try {
        result = await deps.run('security', ['-i'], Buffer.from(command, 'utf8'), KEYCHAIN_TIMEOUT_MS);
      } catch {
        return { ok: false, reason: 'unavailable' };
      }
      if (result.code === 0) return { ok: true };
      return { ok: false, reason: result.code === null ? 'locked' : 'unavailable' };
    },
  };
}
