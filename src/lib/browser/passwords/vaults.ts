// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser-passwords/browser-password-vaults.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046 adaptations (PRD WI-4, D-4, D-20): one vault per Overdeck browser profile at
// `<browserHome>/passwords/<encodeURIComponent(profileId)>.vault.json`; Incognito has none
// (`vaultFor('incognito')` is null). The registry is keyed by file path, as in Orca, so two Overdeck
// homes (a test home, a peer dashboard) never share a store. `forgetPasswordVault` deletes a
// profile's vault for `deleteProfile`; a failure is logged with the profile id only and answers
// false. The default registry builds its os-seal lazily: creating it touches no key store.
import { hostname } from 'node:os';
import { join } from 'node:path';
import { INCOGNITO_BROWSER_PROFILE_ID } from '@overdeck/contracts';

import { browserHomeDir } from '../host-lock.js';
import { createOsSeal, homeTagOf, type OsSeal } from './os-seal.js';
import { BrowserPasswordStore } from './vault-store.js';

export interface BrowserPasswordVaultsConfig {
  readonly passwordsDir: string;
  readonly seal: OsSeal;
  readonly machine: string;
  readonly now?: () => number;
}

export interface BrowserPasswordVaults {
  readonly passwordsDir: string;
  readonly seal: OsSeal;
  readonly machine: string;
  /** The profile's vault; null for Incognito, which keeps no saved logins. */
  readonly vaultFor: (profileId: string) => BrowserPasswordStore | null;
  /** Deletes the profile's vault file; false while its saved logins are still on disk. */
  readonly forget: (profileId: string) => Promise<boolean>;
}

const stores = new Map<string, BrowserPasswordStore>();

export const browserPasswordsDir = (browserHome: string = browserHomeDir()): string => join(browserHome, 'passwords');

export const vaultFilePath = (passwordsDir: string, profileId: string): string =>
  join(passwordsDir, `${encodeURIComponent(profileId)}.vault.json`);

export function createPasswordVaults(config: BrowserPasswordVaultsConfig): BrowserPasswordVaults {
  const vaultFor = (profileId: string): BrowserPasswordStore | null => {
    if (profileId === INCOGNITO_BROWSER_PROFILE_ID) return null;
    const filePath = vaultFilePath(config.passwordsDir, profileId);
    let store = stores.get(filePath);
    if (!store) {
      store = new BrowserPasswordStore({ filePath, seal: config.seal, machine: config.machine, now: config.now });
      stores.set(filePath, store);
    }
    return store;
  };
  const forget = async (profileId: string): Promise<boolean> => {
    if (profileId === INCOGNITO_BROWSER_PROFILE_ID) return true;
    const filePath = vaultFilePath(config.passwordsDir, profileId);
    const store = stores.get(filePath) ?? new BrowserPasswordStore({ filePath, seal: config.seal, machine: config.machine });
    let deleted = false;
    try {
      deleted = (await store.deleteFile()).ok;
    } catch {
      deleted = false;
    }
    if (deleted) {
      stores.delete(filePath);
    } else {
      console.warn('[browser-passwords] Could not delete saved logins for profile', profileId);
    }
    return deleted;
  };
  return { passwordsDir: config.passwordsDir, seal: config.seal, machine: config.machine, vaultFor, forget };
}

let defaultVaults: { readonly home: string; readonly vaults: BrowserPasswordVaults } | null = null;

/** The vaults of this server's Overdeck home; built on first use, and again if the home moves (tests). */
export function defaultPasswordVaults(): BrowserPasswordVaults {
  const home = browserHomeDir();
  if (defaultVaults?.home !== home) {
    const passwordsDir = browserPasswordsDir(home);
    const machine = hostname();
    const seal = createOsSeal({ platform: process.platform, passwordsDir, homeTag: homeTagOf(home), machine });
    defaultVaults = { home, vaults: createPasswordVaults({ passwordsDir, seal, machine }) };
  }
  return defaultVaults.vaults;
}

/** For a browser profile being deleted (D-20): removes its saved logins. */
export function forgetPasswordVault(profileId: string): Promise<boolean> {
  return defaultPasswordVaults().forget(profileId);
}
