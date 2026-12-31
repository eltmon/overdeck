/**
 * setupVault(): the state changes behind `pan vault setup` (PAN-4446 WI-1).
 *
 * Creates (or reuses) the vault key, initializes the remote or checks it is a
 * vault for this key, writes the encrypted header, records this machine's
 * identity, stores the backend URL and syncs once. A new key can then be
 * wrapped under a passphrase as `keywrap/v1` (PAN-4328).
 *
 * Prints nothing and never exits: the CLI (`src/cli/commands/vault/setup.ts`)
 * and the dashboard vault service both call it and render the tagged result.
 * Error messages are the CLI's exact strings (D-3).
 */
import { rm } from 'node:fs/promises';
import { join } from 'node:path';
import { ensureEnvironmentIdentity } from '../environment-identity.js';
import { openOrInitBackend, type InitializedBackend } from './backend.js';
import { readVaultConfig, vaultDir, writeVaultConfig } from './config.js';
import { HEADER_REF_NAME, encryptRef, newVaultHeader, readVaultHeader, VaultAuthenticationError } from './format.js';
import { createVaultKey, deriveSubkeys, keyToPhrase, loadVaultKey, saveVaultKey } from './identity.js';
import { checkPassphraseStrength, generatePassphrase, wrapVaultKey } from './keywrap.js';
import { isHostedBackend } from './store/hosted.js';
import { KEYWRAP_OBJECT_NAME, VaultOfflineError, VaultRefusedError, type CasResult } from './store/types.js';
import { syncOnce } from './sync.js';

export const KEY_LOSS_WARNING =
  'Anyone with these words can read your vault. Losing every device and these words loses the vault.';

export type SetupPassphrase = { mode: 'generate' } | { mode: 'custom'; value: string } | { mode: 'none' };

export interface SetupCreated {
  recoveryPhrase: string;
  machine: { label: string; environmentId: string };
  backend: string;
}

export interface SetupVaultInput {
  url: string;
  /**
   * A value (dashboard), or a callback (CLI) called once, only when a new key was
   * created, after the vault is live and before the keywrap is stored.
   * A direct `custom` value is strength-checked before anything is created;
   * a callback's `custom` value is trusted (the CLI validated it).
   */
  passphrase: SetupPassphrase | ((created: SetupCreated) => Promise<SetupPassphrase>);
}

export type SetupErrorCode = 'weak-passphrase' | 'other-backend' | 'unreachable' | 'store-error' | 'foreign-vault' | 'race-lost';

export type SetupVaultResult =
  | {
      status: 'created';
      backend: string;
      machine: { label: string; environmentId: string };
      /** Null when an existing key file was reused (no phrase is shown, no passphrase offered). */
      recoveryPhrase: string | null;
      passphrase: { stored: true; generated: string | null } | { stored: false; error: string | null };
    }
  | { status: 'already-set-up'; backend: string }
  | { status: 'error'; code: SetupErrorCode; message: string };

function setupError(code: SetupErrorCode, message: string): SetupVaultResult {
  return { status: 'error', code, message };
}

export async function setupVault(input: SetupVaultInput): Promise<SetupVaultResult> {
  const { url, passphrase } = input;
  // Validate a direct passphrase before anything is created, so a weak one
  // never leaves a half-set-up vault behind.
  if (typeof passphrase !== 'function' && passphrase.mode === 'custom') {
    const strength = checkPassphraseStrength(passphrase.value);
    if (!strength.ok) return setupError('weak-passphrase', strength.message);
  }

  const config = await readVaultConfig();
  if (config.backend && config.backend !== url) {
    return setupError(
      'other-backend',
      `Session Vault is already enabled with backend ${config.backend}. Run pan vault status, or remove that backend from vault/config.json first.`,
    );
  }
  const existingKey = await loadVaultKey();
  const alreadySetUp: SetupVaultResult = { status: 'already-set-up', backend: url };
  const configured = config.backend === url && existingKey !== null;
  // A vault on overdeck.ai can have been emptied since: then this creates it again.
  if (configured && !isHostedBackend(url)) return alreadySetUp;

  const key = existingKey ?? createVaultKey();
  const keys = deriveSubkeys(key);
  let opened: InitializedBackend;
  try {
    opened = await openOrInitBackend(url, { sameAddress: true });
  } catch (error) {
    if (error instanceof VaultOfflineError) return setupError('unreachable', `Could not reach ${url}: ${error.message}`);
    return setupError('store-error', (error as Error).message);
  }

  const { store, discard } = opened;

  // Save the key BEFORE the header reaches the remote: a crash in between must
  // never leave a vault locked by a key that was neither stored nor shown.
  if (!existingKey) await saveVaultKey(key);
  const forgetNewKey = async (): Promise<void> => {
    if (!existingKey) await rm(join(vaultDir(), 'key'), { force: true });
  };

  const header = await store.readRef(HEADER_REF_NAME);
  if (header) {
    try {
      const value = await readVaultHeader(header.value, keys);
      if (!value) throw new Error('header is not a vault header');
    } catch (error) {
      if (!(error instanceof VaultAuthenticationError) && !(error instanceof Error)) throw error;
      await forgetNewKey();
      await discard();
      return setupError('foreign-vault', `${url} is already a vault protected by another key. Run: pan vault join ${url}`);
    }
    if (configured) return alreadySetUp;
  } else {
    let outcome: CasResult;
    try {
      outcome = await store.casRef(HEADER_REF_NAME, null, await encryptRef(HEADER_REF_NAME, newVaultHeader(), keys));
    } catch (error) {
      if (error instanceof VaultRefusedError) {
        await forgetNewKey();
        await discard();
        return setupError('store-error', error.message);
      }
      if (!(error instanceof VaultOfflineError)) throw error;
      // The header may have arrived, so the key stays.
      const phraseHint = existingKey ? '' : ' If that shows no recovery phrase, pan vault rotate-key makes a new one.';
      return setupError('unreachable', `Could not reach ${url}: ${error.message}. Run pan vault setup ${url} again.${phraseHint}`);
    }
    if (outcome !== 'ok') {
      await forgetNewKey();
      await discard();
      return setupError('race-lost', `Another machine initialized ${url} first. Run: pan vault join ${url}`);
    }
  }

  const me = await ensureEnvironmentIdentity();
  const machine = { label: me.label, environmentId: me.environmentId };
  await writeVaultConfig({ backend: url });
  // Register this machine (m/ ref) and prime the list cache.
  await syncOnce({ store, keys });

  if (existingKey) {
    return { status: 'created', backend: url, machine, recoveryPhrase: null, passphrase: { stored: false, error: null } };
  }

  const recoveryPhrase = keyToPhrase(key);
  const chosen = typeof passphrase === 'function' ? await passphrase({ recoveryPhrase, machine, backend: url }) : passphrase;
  const created = { status: 'created' as const, backend: url, machine, recoveryPhrase };
  if (chosen.mode === 'none') return { ...created, passphrase: { stored: false, error: null } };
  const value = chosen.mode === 'generate' ? generatePassphrase() : chosen.value;
  const generated = chosen.mode === 'generate' ? value : null;
  try {
    await store.putSlot(KEYWRAP_OBJECT_NAME, await wrapVaultKey(key, value));
  } catch (error) {
    if (!(error instanceof VaultOfflineError || error instanceof VaultRefusedError)) throw error;
    return { ...created, passphrase: { stored: false, error: error.message } };
  }
  return { ...created, passphrase: { stored: true, generated } };
}
