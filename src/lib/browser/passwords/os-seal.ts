/**
 * Sealing for saved browser passwords (PAN-6046 PRD D-3, D-4, WI-3).
 *
 * One 32-byte random master key per Overdeck home seals every password vault of that home, the
 * design of Electron `safeStorage` and Chromium `os_crypt`. The key lives in the OS key store and
 * never in a file beside the vaults (Windows keeps a DPAPI blob only the same Windows user opens):
 *
 *   - Linux: Secret Service over D-Bus (`linux-secret-service.ts`), attributes
 *     `{ application: 'overdeck', purpose: 'browser-passwords', home: <homeTag> }`.
 *   - macOS: the login Keychain (`os-seal-darwin.ts`).
 *   - Windows: a DPAPI blob file (`os-seal-windows.ts`).
 *   - Other platforms: `unsupportedPlatform`.
 *
 * `homeTag` (`homeTagOf`) keeps two Overdeck homes on one machine from replacing each other's key.
 * A key is created only when the store has none AND no vault file exists; a vault without a key is
 * `keyLost` and nothing is written. A new key is read back before use, so a store that silently
 * failed to keep it answers `noKeyStore` instead of sealing with a key that would be lost.
 *
 * Constructing the seal touches nothing. The first `availability()` loads the key (single-flight);
 * a loaded key is cached for the server's life; a failure is held for `FAILURE_HOLD_MS`, so a
 * locked keyring does not raise a new unlock prompt on the server's screen at every field focus.
 *
 * Sealed values: AES-256-GCM, a 12-byte random IV, AAD `overdeck-browser-passwords-v1`, written as
 * `'v1.' + base64(iv ‖ tag ‖ ciphertext)`. The plaintext is `JSON.stringify([kind, id, origin,
 * value])` (Orca's binding), so a value copied under another entry does not open. Nothing here logs,
 * and no error carries a key or a value.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import {
  browserPasswordsUnavailableCopy,
  type BrowserPasswordUnavailableReason,
  type BrowserPasswordsAvailability,
} from '@overdeck/contracts';

import {
  readLinuxSecretByAttributes,
  writeLinuxSecret,
  type LinuxSecretDeps,
} from '../cookie-import/linux-secret-service.js';
import { decodeMasterKey, MASTER_KEY_BYTES, type OsKeyStore } from './key-store.js';
import { darwinKeyStore } from './os-seal-darwin.js';
import { windowsKeyStore } from './os-seal-windows.js';
import { runProcess, type RunProcess } from './run-process.js';

/** How long a failed key load answers without asking the key store again. */
export const FAILURE_HOLD_MS = 30_000;
export const LINUX_SECRET_LABEL = 'Overdeck browser passwords';

const SEAL_VERSION = 'v1.';
const IV_BYTES = 12;
const TAG_BYTES = 16;
const AAD = Buffer.from('overdeck-browser-passwords-v1', 'utf8');

/** What a sealed value belongs to: the vault index (`['index', '', '']`), or one entry's password or note. */
export type SealBinding = readonly [kind: 'index' | 'password' | 'note', id: string, origin: string];

export interface OsSealDeps {
  readonly platform: NodeJS.Platform;
  /** `<browserHome>/passwords`; vault files and the Windows key blob live here. */
  readonly passwordsDir: string;
  readonly homeTag: string;
  /** The server machine's name, for the unavailable copy. */
  readonly machine: string;
  /** Tests (and the real-Chromium check): use this key and never touch a key store. */
  readonly keyProvider?: () => Buffer;
  /** Replaces the platform's key store. */
  readonly keyStore?: OsKeyStore;
  readonly run?: RunProcess;
  readonly linux?: LinuxSecretDeps;
  readonly env?: NodeJS.ProcessEnv;
  /** True when `passwordsDir` holds a `*.vault.json`. */
  readonly hasVaultFiles?: (dir: string) => Promise<boolean>;
  readonly now?: () => number;
  readonly randomKey?: () => Buffer;
}

export interface OsSeal {
  /** Loads the key on first call; later calls answer from the cache. */
  readonly availability: () => Promise<BrowserPasswordsAvailability>;
  /** Seals `plain` for `binding`. Throws when `availability()` has not loaded a key. */
  readonly seal: (binding: SealBinding, plain: string) => string;
  /** The value sealed for `binding`, or null when it was sealed for another binding, is damaged or no key is loaded. */
  readonly unseal: (binding: SealBinding, sealed: string) => string | null;
}

/** `sha256(browserHome).hex.slice(0, 16)` (D-3). */
export const homeTagOf = (browserHome: string): string =>
  createHash('sha256').update(browserHome).digest('hex').slice(0, 16);

const defaultHasVaultFiles = async (dir: string): Promise<boolean> => {
  try {
    return (await readdir(dir)).some((name) => name.endsWith('.vault.json'));
  } catch (error) {
    // A directory we cannot list may hold vaults: never treat it as empty.
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
};

/** Linux: the key is a base64 string in the default Secret Service collection. */
export function linuxKeyStore(homeTag: string, deps: LinuxSecretDeps = {}): OsKeyStore {
  const attributes = { application: 'overdeck', purpose: 'browser-passwords', home: homeTag };
  return {
    read: async () => {
      const found = await readLinuxSecretByAttributes(attributes, deps);
      if (!found.ok) return { ok: false, reason: found.reason };
      const key = decodeMasterKey(found.secret);
      return key ? { ok: true, key } : { ok: false, reason: 'unreadable' };
    },
    write: (key) => writeLinuxSecret(attributes, LINUX_SECRET_LABEL, key.toString('base64'), deps),
  };
}

function platformKeyStore(deps: OsSealDeps): OsKeyStore | null {
  if (deps.keyStore) return deps.keyStore;
  const run = deps.run ?? runProcess;
  switch (deps.platform) {
    case 'linux':
      return linuxKeyStore(deps.homeTag, deps.linux);
    case 'darwin':
      return darwinKeyStore({ homeTag: deps.homeTag, run });
    case 'win32':
      return windowsKeyStore({ passwordsDir: deps.passwordsDir, run, env: deps.env ?? process.env });
    default:
      return null;
  }
}

type KeyLoad = { readonly ok: true; readonly key: Buffer } | { readonly ok: false; readonly reason: BrowserPasswordUnavailableReason };

const readFailure = (reason: 'locked' | 'unavailable' | 'unreadable'): BrowserPasswordUnavailableReason =>
  reason === 'locked' ? 'keyStoreLocked' : reason === 'unreadable' ? 'keyLost' : 'noKeyStore';

async function loadKey(store: OsKeyStore, deps: OsSealDeps): Promise<KeyLoad> {
  const read = await store.read();
  if (read.ok) return read;
  if (read.reason !== 'absent') return { ok: false, reason: readFailure(read.reason) };
  if (await (deps.hasVaultFiles ?? defaultHasVaultFiles)(deps.passwordsDir)) return { ok: false, reason: 'keyLost' };
  const key = (deps.randomKey ?? (() => randomBytes(MASTER_KEY_BYTES)))();
  const written = await store.write(key);
  if (!written.ok) return { ok: false, reason: written.reason === 'locked' ? 'keyStoreLocked' : 'noKeyStore' };
  // CP-10.2: a store that reported success but kept nothing (or something else) must not be used.
  const back = await store.read();
  return back.ok && back.key.equals(key) ? back : { ok: false, reason: 'noKeyStore' };
}

export function createOsSeal(deps: OsSealDeps): OsSeal {
  const now = deps.now ?? Date.now;
  let key: Buffer | null = null;
  let loading: Promise<KeyLoad> | null = null;
  let held: { readonly reason: BrowserPasswordUnavailableReason; readonly at: number } | null = null;

  const unavailable = (reason: BrowserPasswordUnavailableReason): BrowserPasswordsAvailability => ({
    available: false,
    reason,
    message: browserPasswordsUnavailableCopy(reason, { machine: deps.machine }),
  });

  const load = (): Promise<KeyLoad> => {
    if (deps.keyProvider) return Promise.resolve({ ok: true, key: deps.keyProvider() });
    const store = platformKeyStore(deps);
    if (!store) return Promise.resolve({ ok: false, reason: 'unsupportedPlatform' });
    return loadKey(store, deps).catch((): KeyLoad => ({ ok: false, reason: 'noKeyStore' }));
  };

  const availability = async (): Promise<BrowserPasswordsAvailability> => {
    if (key) return { available: true };
    if (held && now() - held.at < FAILURE_HOLD_MS) return unavailable(held.reason);
    loading ??= load().finally(() => {
      loading = null;
    });
    const result = await loading;
    if (result.ok) {
      key = result.key;
      held = null;
      return { available: true };
    }
    held = { reason: result.reason, at: now() };
    return unavailable(result.reason);
  };

  const seal = (binding: SealBinding, plain: string): string => {
    if (!key) throw new Error('Saved passwords are not available: the master key is not loaded.');
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(AAD);
    const ciphertext = Buffer.concat([cipher.update(JSON.stringify([...binding, plain]), 'utf8'), cipher.final()]);
    return SEAL_VERSION + Buffer.concat([iv, cipher.getAuthTag(), ciphertext]).toString('base64');
  };

  const unseal = (binding: SealBinding, sealed: string): string | null => {
    if (!key || !sealed.startsWith(SEAL_VERSION)) return null;
    const bytes = Buffer.from(sealed.slice(SEAL_VERSION.length), 'base64');
    if (bytes.length < IV_BYTES + TAG_BYTES) return null;
    try {
      const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, IV_BYTES));
      decipher.setAAD(AAD);
      decipher.setAuthTag(bytes.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
      const plain = Buffer.concat([decipher.update(bytes.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString('utf8');
      const payload: unknown = JSON.parse(plain);
      if (
        Array.isArray(payload) &&
        payload.length === 4 &&
        payload[0] === binding[0] &&
        payload[1] === binding[1] &&
        payload[2] === binding[2] &&
        typeof payload[3] === 'string'
      ) {
        return payload[3];
      }
    } catch {
      // A wrong key, a damaged value or another binding: all read as "does not open".
    }
    return null;
  };

  return { availability, seal, unseal };
}
