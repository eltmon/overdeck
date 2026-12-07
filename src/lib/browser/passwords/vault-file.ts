// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser-passwords/browser-password-vault-file.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046 adaptations (PRD WI-4, D-4, NFR-3): sealing goes through os-seal (AES-256-GCM under the
// OS-kept master key) instead of Electron's SecretStore, so a sealed value is os-seal's `v1.…`
// string and the index is sealed with the binding `['index', '', '']`. File I/O uses fs/promises;
// a write goes to `<file>.tmp-<random>` (mode 0600, directory 0700) and is renamed into place.
// A failure carries the availability reason (`unreadable`, `keyLost`, …) instead of Orca's message,
// and a failed write is its own `write-failed`. The format tag is `overdeck-browser-passwords-v1`.
//
// On-disk vault (Orca): usernames and sites sit in one sealed index; each password and note is
// sealed on its own, so a fill or reveal unseals exactly one.
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { BrowserPasswordEntrySummary, BrowserPasswordUnavailableReason } from '@overdeck/contracts';

import type { OsSeal } from './os-seal.js';

const VAULT_FORMAT = 'overdeck-browser-passwords-v1';
const INDEX_BINDING = ['index', '', ''] as const;

type PersistedVault = {
  version: 1;
  format: typeof VAULT_FORMAT;
  /** Sealed JSON of {@link BrowserPasswordVaultIndex}. */
  index: string;
  /** entry id → sealed password. */
  passwords: Record<string, string>;
  /** entry id → sealed note. */
  notes: Record<string, string>;
};

export type BrowserPasswordVaultIndex = {
  entries: BrowserPasswordEntrySummary[];
  neverOrigins: string[];
};

export type BrowserPasswordVaultState = {
  index: BrowserPasswordVaultIndex;
  /** entry id → sealed password, still sealed in memory. */
  passwords: Record<string, string>;
  /** entry id → sealed note, sealed apart from the index like passwords. */
  notes: Record<string, string>;
};

export type BrowserPasswordStoreFailure =
  /** Passwords cannot be used now; `cause` is the reason Settings shows. */
  | { ok: false; reason: 'unavailable'; cause: BrowserPasswordUnavailableReason }
  | { ok: false; reason: 'not-found' }
  /** An origin that is not http(s), an empty password, or a username already saved for the site. */
  | { ok: false; reason: 'invalid-origin' | 'invalid-password' | 'duplicate' }
  /** The vault could not be written; nothing changed. */
  | { ok: false; reason: 'write-failed' };

export type BrowserPasswordStoreResult<T> = { ok: true; value: T } | BrowserPasswordStoreFailure;

export function browserPasswordsUnavailable(cause: BrowserPasswordUnavailableReason): BrowserPasswordStoreFailure {
  return { ok: false, reason: 'unavailable', cause };
}

/** Whose value a ciphertext is. Sealed with it, so a value copied under another entry won't open. */
export type BrowserVaultValueBinding = {
  kind: 'password' | 'note';
  id: string;
  origin: string;
};

export const emptyBrowserPasswordVault = (): BrowserPasswordVaultState => ({
  index: { entries: [], neverOrigins: [] },
  passwords: {},
  notes: {},
});

export function sealBrowserVaultValue(seal: OsSeal, binding: BrowserVaultValueBinding, plain: string): string {
  return seal.seal([binding.kind, binding.id, binding.origin], plain);
}

export function unsealBrowserPassword(
  seal: OsSeal,
  state: BrowserPasswordVaultState,
  id: string,
): BrowserPasswordStoreResult<string> {
  return unsealVaultValue(seal, state, 'password', id, state.passwords[id]);
}

/** An entry with no note reads back as ''. */
export function unsealBrowserNote(
  seal: OsSeal,
  state: BrowserPasswordVaultState,
  id: string,
): BrowserPasswordStoreResult<string> {
  return id in state.notes ? unsealVaultValue(seal, state, 'note', id, state.notes[id]) : { ok: true, value: '' };
}

function unsealVaultValue(
  seal: OsSeal,
  state: BrowserPasswordVaultState,
  kind: BrowserVaultValueBinding['kind'],
  id: string,
  sealed: string | undefined,
): BrowserPasswordStoreResult<string> {
  const entry = state.index.entries.find((candidate) => candidate.id === id);
  if (sealed === undefined || !entry) {
    return { ok: false, reason: 'not-found' };
  }
  const value = seal.unseal([kind, id, entry.origin], sealed);
  // A value bound to another entry reads like one sealed under another key.
  return value === null ? browserPasswordsUnavailable('keyLost') : { ok: true, value };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEntrySummary(value: unknown): value is BrowserPasswordEntrySummary {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    typeof value.origin === 'string' &&
    typeof value.username === 'string' &&
    typeof value.createdAt === 'number' &&
    typeof value.updatedAt === 'number' &&
    (value.lastUsedAt === null || typeof value.lastUsedAt === 'number')
  );
}

function parseIndex(json: string): BrowserPasswordVaultIndex | null {
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return null;
  }
  if (
    !isRecord(value) ||
    !Array.isArray(value.entries) ||
    !value.entries.every(isEntrySummary) ||
    !Array.isArray(value.neverOrigins) ||
    !value.neverOrigins.every((origin) => typeof origin === 'string')
  ) {
    return null;
  }
  return { entries: value.entries, neverOrigins: value.neverOrigins };
}

function parsePersistedVault(text: string): PersistedVault | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (
    !isRecord(value) ||
    value.version !== 1 ||
    value.format !== VAULT_FORMAT ||
    typeof value.index !== 'string' ||
    !isRecord(value.passwords)
  ) {
    return null;
  }
  const passwords = readSealedMap(value.passwords);
  const notes = value.notes === undefined ? {} : readSealedMap(value.notes);
  return passwords && notes ? { version: 1, format: VAULT_FORMAT, index: value.index, passwords, notes } : null;
}

function readSealedMap(value: unknown): Record<string, string> | null {
  if (!isRecord(value)) {
    return null;
  }
  const map: Record<string, string> = {};
  for (const [id, sealed] of Object.entries(value)) {
    if (typeof sealed !== 'string') {
      return null;
    }
    map[id] = sealed;
  }
  return map;
}

/**
 * A missing file is an empty vault; any other failure is unavailable, so callers never overwrite
 * it. A file that does not parse is `unreadable`; one whose index does not open is `keyLost`.
 */
export async function readBrowserPasswordVault(
  seal: OsSeal,
  filePath: string,
): Promise<BrowserPasswordStoreResult<BrowserPasswordVaultState>> {
  let text: string;
  try {
    text = await readFile(filePath, 'utf8');
  } catch (error) {
    // Wider than ENOENT on purpose: no other read failure is evidence the vault is empty.
    return (error as NodeJS.ErrnoException).code === 'ENOENT'
      ? { ok: true, value: emptyBrowserPasswordVault() }
      : browserPasswordsUnavailable('unreadable');
  }
  // Why corrupt also fails closed: rewriting it would destroy whatever logins it still holds.
  const persisted = parsePersistedVault(text);
  if (!persisted) {
    return browserPasswordsUnavailable('unreadable');
  }
  const indexJson = seal.unseal(INDEX_BINDING, persisted.index);
  const index = indexJson === null ? null : parseIndex(indexJson);
  return index
    ? { ok: true, value: { index, passwords: persisted.passwords, notes: persisted.notes } }
    : browserPasswordsUnavailable('keyLost');
}

/** Writes `state` atomically: a mode-0600 temp file renamed over the vault. */
export async function writeBrowserPasswordVault(
  seal: OsSeal,
  filePath: string,
  state: BrowserPasswordVaultState,
): Promise<BrowserPasswordStoreResult<true>> {
  const temp = `${filePath}.tmp-${randomBytes(6).toString('hex')}`;
  try {
    const persisted: PersistedVault = {
      version: 1,
      format: VAULT_FORMAT,
      index: seal.seal(INDEX_BINDING, JSON.stringify(state.index)),
      passwords: state.passwords,
      notes: state.notes,
    };
    await mkdir(dirname(filePath), { recursive: true, mode: 0o700 });
    await writeFile(temp, JSON.stringify(persisted), { mode: 0o600 });
    await rename(temp, filePath);
    return { ok: true, value: true };
  } catch {
    await rm(temp, { force: true }).catch(() => undefined);
    return { ok: false, reason: 'write-failed' };
  }
}

/** `state` without one entry, its password and its note. */
export function withoutBrowserPasswordEntry(state: BrowserPasswordVaultState, id: string): BrowserPasswordVaultState {
  const { [id]: _password, ...passwords } = state.passwords;
  const { [id]: _note, ...notes } = state.notes;
  return {
    index: { ...state.index, entries: state.index.entries.filter((entry) => entry.id !== id) },
    passwords,
    notes,
  };
}

export async function removeBrowserPasswordVaultFile(filePath: string): Promise<BrowserPasswordStoreResult<true>> {
  try {
    await rm(filePath, { force: true });
    return { ok: true, value: true };
  } catch {
    return { ok: false, reason: 'write-failed' };
  }
}

export type BrowserPasswordEntryChange = Partial<BrowserPasswordEntrySummary> & {
  sealedPassword?: string;
  /** null removes the note. */
  sealedNote?: string | null;
};

export function changeBrowserPasswordVaultEntry(
  state: BrowserPasswordVaultState,
  entry: BrowserPasswordEntrySummary,
  change: BrowserPasswordEntryChange,
): { state: BrowserPasswordVaultState; entry: BrowserPasswordEntrySummary } {
  const id = entry.id;
  const { sealedPassword, sealedNote, ...fields } = change;
  const updated = { ...entry, ...fields };
  const notes = { ...state.notes };
  if (sealedNote === null) {
    delete notes[id];
  } else if (sealedNote !== undefined) {
    notes[id] = sealedNote;
  }
  const next = {
    notes,
    index: {
      ...state.index,
      entries: state.index.entries.map((candidate) => (candidate.id === id ? updated : candidate)),
    },
    passwords: sealedPassword === undefined ? state.passwords : { ...state.passwords, [id]: sealedPassword },
  };
  return { state: next, entry: updated };
}
