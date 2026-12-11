// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/browser-passwords/browser-password-store.ts @ 4fca6c96e54d443511c4e71eb85c4fb7f1fe2ff7
//
// PAN-6046 adaptations (PRD WI-4, D-4, D-22, NFR-3): every method is async and runs through one
// promise chain per vault, so two mutations never interleave their read-modify-write. Protection is
// os-seal's `availability()` (the OS-kept master key), checked on every call. `list` also answers
// the never-save origins. `add` takes an optional note and, for Settings, can refuse a username
// already saved for the site (`replaceExisting: false` → `duplicate`); `edit` changes the site,
// username, password or note at once and re-seals the password and note when the origin changes,
// because their binding names the origin. `deleteAll` removes the file and keeps the store usable;
// `deleteFile` (profile deletion) retires it. No exported Effect wrappers (D-22).
//
// One browser profile's saved logins (Orca): fails closed. With no master key, or a vault it
// cannot read or unseal, every operation reports unavailable and the file is never rewritten. The
// index is cached after the first read; passwords stay sealed.
import { randomUUID } from 'node:crypto';
import type {
  BrowserPasswordEntrySummary,
  BrowserPasswordImportSummary,
  BrowserPasswordsAvailability,
} from '@overdeck/contracts';
import { browserPasswordsUnavailableCopy } from '@overdeck/contracts';

import { mergeBrowserPasswordImportRows, type BrowserPasswordImportRow } from './import-merge.js';
import { matchBrowserPasswordEntries, toBrowserPasswordOrigin, type BrowserPasswordMatches } from './origin.js';
import type { OsSeal } from './os-seal.js';
import {
  browserPasswordsUnavailable,
  changeBrowserPasswordVaultEntry,
  emptyBrowserPasswordVault,
  readBrowserPasswordVault,
  removeBrowserPasswordVaultFile,
  sealBrowserVaultValue,
  unsealBrowserNote,
  unsealBrowserPassword,
  withoutBrowserPasswordEntry,
  writeBrowserPasswordVault,
  type BrowserPasswordEntryChange,
  type BrowserPasswordStoreResult,
  type BrowserPasswordVaultState,
} from './vault-file.js';

export type BrowserPasswordAddResult = {
  entry: BrowserPasswordEntrySummary;
  /** False when an entry for the same origin and username was updated instead. */
  created: boolean;
};

export type BrowserPasswordEdit = {
  /** A site as typed, e.g. `github.com` or `https://github.com/login`; reduced to its origin. */
  readonly site?: string;
  readonly username?: string;
  readonly password?: string;
  /** '' removes the note. */
  readonly note?: string;
};

/** Reduces a typed site to its origin; a bare host is read as https (Orca's Settings form). */
export function siteToBrowserPasswordOrigin(site: string): string | null {
  const trimmed = site.trim();
  if (!trimmed) return null;
  return toBrowserPasswordOrigin(/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`);
}

export interface BrowserPasswordStoreOptions {
  readonly filePath: string;
  readonly seal: OsSeal;
  /** The server machine's name, for the unavailable copy. */
  readonly machine: string;
  readonly now?: () => number;
}

export class BrowserPasswordStore {
  readonly filePath: string;
  private readonly seal: OsSeal;
  private readonly machine: string;
  private readonly now: () => number;
  private retired = false;
  private cache: BrowserPasswordVaultState | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(options: BrowserPasswordStoreOptions) {
    this.filePath = options.filePath;
    this.seal = options.seal;
    this.machine = options.machine;
    this.now = options.now ?? Date.now;
  }

  /** Runs `work` after every earlier call on this vault has settled. */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.queue.then(work, work);
    this.queue = next.catch(() => undefined);
    return next;
  }

  private async load(): Promise<BrowserPasswordStoreResult<BrowserPasswordVaultState>> {
    if (this.retired) {
      return browserPasswordsUnavailable('unreadable');
    }
    // Checked every call: the key store can become unavailable after the cache was filled.
    const protection = await this.seal.availability();
    if (!protection.available) {
      return browserPasswordsUnavailable(protection.reason);
    }
    if (this.cache) {
      return { ok: true, value: this.cache };
    }
    const read = await readBrowserPasswordVault(this.seal, this.filePath);
    if (read.ok) {
      this.cache = read.value;
    }
    return read;
  }

  /** The cache moves only once the file holds `next`. */
  private async save(next: BrowserPasswordVaultState): Promise<BrowserPasswordStoreResult<true>> {
    const written = await writeBrowserPasswordVault(this.seal, this.filePath, next);
    if (written.ok) {
      this.cache = next;
    }
    return written;
  }

  private async updateEntry(
    id: string,
    change: (
      entry: BrowserPasswordEntrySummary,
      state: BrowserPasswordVaultState,
    ) => BrowserPasswordStoreResult<BrowserPasswordEntryChange>,
  ): Promise<BrowserPasswordStoreResult<BrowserPasswordEntrySummary>> {
    const loaded = await this.load();
    if (!loaded.ok) {
      return loaded;
    }
    const state = loaded.value;
    const current = state.index.entries.find((entry) => entry.id === id);
    if (!current) {
      return { ok: false, reason: 'not-found' };
    }
    const changed = change(current, state);
    if (!changed.ok) {
      return changed;
    }
    const { state: next, entry: updated } = changeBrowserPasswordVaultEntry(state, current, changed.value);
    const saved = await this.save(next);
    return saved.ok ? { ok: true, value: updated } : saved;
  }

  availability(): Promise<BrowserPasswordsAvailability> {
    return this.serial(async () => {
      const loaded = await this.load();
      if (loaded.ok) {
        return { available: true } as const;
      }
      const reason = loaded.reason === 'unavailable' ? loaded.cause : 'unreadable';
      return {
        available: false,
        reason,
        message: browserPasswordsUnavailableCopy(reason, { machine: this.machine }),
      } as const;
    });
  }

  list(): Promise<BrowserPasswordStoreResult<{ entries: BrowserPasswordEntrySummary[]; neverOrigins: string[] }>> {
    return this.serial(async () => {
      const loaded = await this.load();
      return loaded.ok
        ? {
            ok: true,
            value: { entries: [...loaded.value.index.entries], neverOrigins: [...loaded.value.index.neverOrigins] },
          }
        : loaded;
    });
  }

  findForOrigin(
    pageOrigin: string,
  ): Promise<BrowserPasswordStoreResult<BrowserPasswordMatches<BrowserPasswordEntrySummary>>> {
    return this.serial(async () => {
      const loaded = await this.load();
      return loaded.ok
        ? { ok: true, value: matchBrowserPasswordEntries(loaded.value.index.entries, pageOrigin) }
        : loaded;
    });
  }

  /** The entry's summary, or not-found. */
  get(id: string): Promise<BrowserPasswordStoreResult<BrowserPasswordEntrySummary>> {
    return this.serial(async () => {
      const loaded = await this.load();
      if (!loaded.ok) return loaded;
      const entry = loaded.value.index.entries.find((candidate) => candidate.id === id);
      return entry ? { ok: true, value: entry } : { ok: false, reason: 'not-found' };
    });
  }

  getPassword(id: string): Promise<BrowserPasswordStoreResult<string>> {
    return this.serial(async () => {
      const loaded = await this.load();
      return loaded.ok ? unsealBrowserPassword(this.seal, loaded.value, id) : loaded;
    });
  }

  getNote(id: string): Promise<BrowserPasswordStoreResult<string>> {
    return this.serial(async () => {
      const loaded = await this.load();
      return loaded.ok ? unsealBrowserNote(this.seal, loaded.value, id) : loaded;
    });
  }

  /** Saves a login. With `replaceExisting` (default, the save prompt) a known username's password is updated. */
  add(
    input: { origin: string; username: string; password: string; note?: string },
    options: { replaceExisting?: boolean } = {},
  ): Promise<BrowserPasswordStoreResult<BrowserPasswordAddResult>> {
    return this.serial(async () => {
      const origin = toBrowserPasswordOrigin(input.origin);
      if (!origin) {
        return { ok: false, reason: 'invalid-origin' };
      }
      if (!input.password) {
        return { ok: false, reason: 'invalid-password' };
      }
      const loaded = await this.load();
      if (!loaded.ok) {
        return loaded;
      }
      const state = loaded.value;
      const existing = state.index.entries.find(
        (entry) => entry.origin === origin && entry.username === input.username,
      );
      if (existing) {
        if (options.replaceExisting === false) {
          return { ok: false, reason: 'duplicate' };
        }
        const updated = await this.updatePasswordNow(existing.id, input.password);
        return updated.ok ? { ok: true, value: { entry: updated.value, created: false } } : updated;
      }
      const id = randomUUID();
      const now = this.now();
      const entry: BrowserPasswordEntrySummary = {
        id,
        origin,
        username: input.username,
        createdAt: now,
        updatedAt: now,
        lastUsedAt: null,
      };
      const notes = { ...state.notes };
      if (input.note) {
        notes[id] = sealBrowserVaultValue(this.seal, { kind: 'note', id, origin }, input.note);
      }
      const saved = await this.save({
        index: { ...state.index, entries: [...state.index.entries, entry] },
        passwords: {
          ...state.passwords,
          [id]: sealBrowserVaultValue(this.seal, { kind: 'password', id, origin }, input.password),
        },
        notes,
      });
      return saved.ok ? { ok: true, value: { entry, created: true } } : saved;
    });
  }

  private updatePasswordNow(
    id: string,
    password: string,
  ): Promise<BrowserPasswordStoreResult<BrowserPasswordEntrySummary>> {
    if (!password) {
      return Promise.resolve({ ok: false, reason: 'invalid-password' });
    }
    return this.updateEntry(id, (current) => ({
      ok: true,
      value: {
        updatedAt: this.now(),
        sealedPassword: sealBrowserVaultValue(this.seal, { kind: 'password', id, origin: current.origin }, password),
      },
    }));
  }

  updatePassword(id: string, password: string): Promise<BrowserPasswordStoreResult<BrowserPasswordEntrySummary>> {
    return this.serial(() => this.updatePasswordNow(id, password));
  }

  /** Changes any of site, username, password and note; refuses a username already saved for the site. */
  edit(id: string, edit: BrowserPasswordEdit): Promise<BrowserPasswordStoreResult<BrowserPasswordEntrySummary>> {
    return this.serial(async () => {
      if (edit.password !== undefined && !edit.password) {
        return { ok: false, reason: 'invalid-password' };
      }
      let origin: string | undefined;
      if (edit.site !== undefined) {
        const parsed = siteToBrowserPasswordOrigin(edit.site);
        if (!parsed) return { ok: false, reason: 'invalid-origin' };
        origin = parsed;
      }
      return this.updateEntry(id, (current, state) => {
        const nextOrigin = origin ?? current.origin;
        const nextUsername = edit.username ?? current.username;
        if (
          state.index.entries.some(
            (entry) => entry.id !== id && entry.origin === nextOrigin && entry.username === nextUsername,
          )
        ) {
          return { ok: false, reason: 'duplicate' };
        }
        let password = edit.password;
        let note = edit.note;
        // The binding names the origin: a moved entry re-seals what it keeps.
        if (nextOrigin !== current.origin) {
          if (password === undefined) {
            const kept = unsealBrowserPassword(this.seal, state, id);
            if (!kept.ok) return kept;
            password = kept.value;
          }
          if (note === undefined) {
            const kept = unsealBrowserNote(this.seal, state, id);
            if (!kept.ok) return kept;
            note = kept.value;
          }
        }
        const change: BrowserPasswordEntryChange = {
          origin: nextOrigin,
          username: nextUsername,
          updatedAt: this.now(),
        };
        if (password !== undefined) {
          change.sealedPassword = sealBrowserVaultValue(
            this.seal,
            { kind: 'password', id, origin: nextOrigin },
            password,
          );
        }
        if (note !== undefined) {
          change.sealedNote = note
            ? sealBrowserVaultValue(this.seal, { kind: 'note', id, origin: nextOrigin }, note)
            : null;
        }
        return { ok: true, value: change };
      });
    });
  }

  markUsed(id: string): Promise<BrowserPasswordStoreResult<BrowserPasswordEntrySummary>> {
    return this.serial(() => this.updateEntry(id, () => ({ ok: true, value: { lastUsedAt: this.now() } })));
  }

  delete(id: string): Promise<BrowserPasswordStoreResult<true>> {
    return this.serial(async () => {
      const loaded = await this.load();
      if (!loaded.ok) {
        return loaded;
      }
      if (!loaded.value.index.entries.some((entry) => entry.id === id)) {
        return { ok: false, reason: 'not-found' };
      }
      return this.save(withoutBrowserPasswordEntry(loaded.value, id));
    });
  }

  /** Deletes every saved login of this profile: the vault file goes, the store stays usable. */
  deleteAll(): Promise<BrowserPasswordStoreResult<number>> {
    return this.serial(async () => {
      const loaded = await this.load();
      if (!loaded.ok) {
        return loaded;
      }
      const count = loaded.value.index.entries.length;
      const removed = await removeBrowserPasswordVaultFile(this.filePath);
      if (!removed.ok) return removed;
      this.cache = emptyBrowserPasswordVault();
      return { ok: true, value: count };
    });
  }

  isNever(origin: string): Promise<BrowserPasswordStoreResult<boolean>> {
    return this.serial(async () => {
      const loaded = await this.load();
      if (!loaded.ok) {
        return loaded;
      }
      const normalized = toBrowserPasswordOrigin(origin);
      return { ok: true, value: normalized !== null && loaded.value.index.neverOrigins.includes(normalized) };
    });
  }

  addNever(origin: string): Promise<BrowserPasswordStoreResult<true>> {
    return this.changeNever(origin, (origins, normalized) =>
      origins.includes(normalized) ? null : [...origins, normalized],
    );
  }

  removeNever(origin: string): Promise<BrowserPasswordStoreResult<true>> {
    return this.changeNever(origin, (origins, normalized) =>
      origins.includes(normalized) ? origins.filter((o) => o !== normalized) : null,
    );
  }

  /** `change` returns null when there is nothing to write. */
  private changeNever(
    origin: string,
    change: (origins: string[], normalized: string) => string[] | null,
  ): Promise<BrowserPasswordStoreResult<true>> {
    return this.serial(async () => {
      const normalized = toBrowserPasswordOrigin(origin);
      if (!normalized) {
        return { ok: false, reason: 'invalid-origin' };
      }
      const loaded = await this.load();
      if (!loaded.ok) {
        return loaded;
      }
      const state = loaded.value;
      const neverOrigins = change(state.index.neverOrigins, normalized);
      return neverOrigins
        ? this.save({ ...state, index: { ...state.index, neverOrigins } })
        : { ok: true, value: true };
    });
  }

  importRows(
    rows: readonly BrowserPasswordImportRow[],
  ): Promise<BrowserPasswordStoreResult<BrowserPasswordImportSummary>> {
    return this.serial(async () => {
      const loaded = await this.load();
      if (!loaded.ok) {
        return loaded;
      }
      const merged = mergeBrowserPasswordImportRows(this.seal, loaded.value, rows, this.now());
      if (!merged.ok) {
        return merged;
      }
      const { state, summary } = merged.value;
      const saved = summary.imported > 0 ? await this.save(state) : null;
      return saved && !saved.ok ? saved : { ok: true, value: summary };
    });
  }

  /** For profile deletion: removes the vault whatever state it is in, and retires the store. */
  deleteFile(): Promise<BrowserPasswordStoreResult<true>> {
    return this.serial(async () => {
      if (this.retired) {
        return { ok: true, value: true } as const;
      }
      const removed = await removeBrowserPasswordVaultFile(this.filePath);
      if (removed.ok) {
        this.cache = null;
        this.retired = true;
      }
      return removed;
    });
  }
}
