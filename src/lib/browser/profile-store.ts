/**
 * Browser profiles and profile bindings in `overdeck.db` (PAN-6044, PRD §5.3). Profiles are
 * user data (epic D7). Built-in profiles (`default`, `incognito`) are never rows: code
 * synthesizes them. Cookie counts, tab counts and "in use" are read live, never stored.
 *
 * `infra.ts` is at its size cap, so this module creates its tables itself, once per database
 * handle, with the idempotent `runSchemaTopUp` (the pattern of `tab-store.ts`). Rows decode one
 * at a time; a damaged row is skipped with one warning per read (as `stored-tabs.ts` does).
 */
import type { BrowserProfileBindingScope, BrowserProfileSource } from '@overdeck/contracts';
import { getOverdeckDatabase, runSchemaTopUp } from '../overdeck/infra.js';
import { createSqliteSiteStore, type SiteStore } from './site-store.js';
import { deleteClosedTabsForProfile } from './closed-tab-store.js';
import { deleteHistoryForProfile } from './history-store.js';

const CREATE_BROWSER_PROFILES =
  'CREATE TABLE IF NOT EXISTS `browser_profiles` (`profile_id` text PRIMARY KEY NOT NULL, `name` text NOT NULL, `kind` text NOT NULL, `owner_kind` text, `owner_ref` text, `source_json` text, `created_at` integer NOT NULL, `updated_at` integer NOT NULL)';
const CREATE_BROWSER_PROFILE_BINDINGS =
  'CREATE TABLE IF NOT EXISTS `browser_profile_bindings` (`scope_kind` text NOT NULL, `scope_ref` text NOT NULL, `profile_id` text NOT NULL, `updated_at` integer NOT NULL, PRIMARY KEY (`scope_kind`, `scope_ref`))';

type Database = ReturnType<typeof getOverdeckDatabase>;
let ensured: Database | null = null;

function database(): Database {
  const db = getOverdeckDatabase();
  if (ensured !== db) {
    runSchemaTopUp(db, CREATE_BROWSER_PROFILES);
    runSchemaTopUp(db, CREATE_BROWSER_PROFILE_BINDINGS);
    ensured = db;
  }
  return db;
}

/** Kinds a stored profile can have; `ephemeral` is only the built-in incognito profile. */
export type StoredProfileKind = 'persistent' | 'imported' | 'managed';

export interface StoredProfile {
  readonly profileId: string;
  readonly name: string;
  readonly kind: StoredProfileKind;
  /** Managed profiles only: the project or issue the profile belongs to. */
  readonly owner: BrowserProfileBindingScope | null;
  /** Imported profiles only (set by P9). */
  readonly source: BrowserProfileSource | null;
  readonly createdAt: number;
  readonly updatedAt: number;
}

export interface StoredProfileBinding {
  readonly scope: BrowserProfileBindingScope;
  readonly profileId: string;
  readonly updatedAt: number;
}

export interface StoredProfileRow {
  readonly profile_id: string;
  readonly name: string;
  readonly kind: string;
  readonly owner_kind: string | null;
  readonly owner_ref: string | null;
  readonly source_json: string | null;
  readonly created_at: number;
  readonly updated_at: number;
}

interface StoredBindingRow {
  readonly scope_kind: string;
  readonly scope_ref: string;
  readonly profile_id: string;
  readonly updated_at: number;
}

export interface ProfileStore {
  readonly listProfiles: () => Promise<StoredProfile[]>;
  readonly getProfile: (profileId: string) => Promise<StoredProfile | null>;
  readonly insertProfile: (profile: StoredProfile) => Promise<void>;
  /** Changes the name, kind or source; returns false when the profile has no row. */
  readonly updateProfile: (
    profileId: string,
    patch: { readonly name?: string; readonly kind?: StoredProfileKind; readonly source?: BrowserProfileSource | null },
  ) => Promise<boolean>;
  /** Deletes the profile's rows in all five tables: profile, bindings, permissions, display, trust. */
  readonly deleteProfileRows: (profileId: string) => Promise<void>;
  readonly listBindings: () => Promise<StoredProfileBinding[]>;
  readonly getBinding: (scope: BrowserProfileBindingScope) => Promise<StoredProfileBinding | null>;
  readonly setBinding: (scope: BrowserProfileBindingScope, profileId: string) => Promise<void>;
  readonly deleteBinding: (scope: BrowserProfileBindingScope) => Promise<void>;
}

export interface ProfileStoreOptions {
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
  /** The site store whose rows `deleteProfileRows` also deletes. */
  readonly sites?: SiteStore;
}

const STORED_KINDS: readonly string[] = ['persistent', 'imported', 'managed'];

/** The `(kind, ref)` columns of a binding scope or a managed profile's owner. */
export function scopeColumns(scope: BrowserProfileBindingScope): { kind: string; ref: string } {
  switch (scope.kind) {
    case 'project':
      return { kind: 'project', ref: scope.projectKey };
    case 'issue':
      return { kind: 'issue', ref: scope.issueId };
    case 'conversation':
      return { kind: 'conversation', ref: scope.name };
  }
}

function scopeFromColumns(kind: string | null, ref: string | null): BrowserProfileBindingScope {
  if (typeof ref !== 'string' || ref === '') throw new Error('scope ref is empty');
  switch (kind) {
    case 'project':
      return { kind: 'project', projectKey: ref };
    case 'issue':
      return { kind: 'issue', issueId: ref };
    case 'conversation':
      return { kind: 'conversation', name: ref };
    default:
      throw new Error(`unknown scope kind ${String(kind)}`);
  }
}

function parseSource(text: string | null): BrowserProfileSource | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('source_json is not JSON');
  }
  const source = value as Record<string, unknown> | null;
  if (
    typeof source !== 'object' ||
    source === null ||
    typeof source.browserFamily !== 'string' ||
    typeof source.profileName !== 'string' ||
    typeof source.importedAt !== 'string'
  ) {
    throw new Error('source_json is not a profile source');
  }
  return { browserFamily: source.browserFamily, profileName: source.profileName, importedAt: source.importedAt };
}

/** Decodes one row; throws with the reason when it is damaged. */
export function decodeStoredProfileRow(row: StoredProfileRow): StoredProfile {
  if (typeof row.profile_id !== 'string' || row.profile_id === '') throw new Error('profile_id is empty');
  if (typeof row.name !== 'string' || row.name === '') throw new Error('name is empty');
  if (!STORED_KINDS.includes(row.kind)) throw new Error(`unknown kind ${String(row.kind)}`);
  const kind = row.kind as StoredProfileKind;
  const owner = row.owner_kind === null && row.owner_ref === null ? null : scopeFromColumns(row.owner_kind, row.owner_ref);
  if (kind === 'managed' && owner === null) throw new Error('managed profile has no owner');
  if (typeof row.created_at !== 'number' || typeof row.updated_at !== 'number') throw new Error('timestamps are not numbers');
  return {
    profileId: row.profile_id,
    name: row.name,
    kind,
    owner,
    source: parseSource(row.source_json),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

const defaultWarn = (message: string) => console.warn(message);

export function createSqliteProfileStore(options: ProfileStoreOptions = {}): ProfileStore {
  const now = options.now ?? Date.now;
  const warn = options.warn ?? defaultWarn;
  const sites = options.sites ?? createSqliteSiteStore({ now, warn });

  const decodeAll = (rows: readonly StoredProfileRow[]): StoredProfile[] => {
    const profiles: StoredProfile[] = [];
    const skipped: string[] = [];
    for (const row of rows) {
      try {
        profiles.push(decodeStoredProfileRow(row));
      } catch (error) {
        skipped.push(`${String(row.profile_id)} (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    if (skipped.length > 0) warn(`[browser] skipped damaged browser_profiles rows: ${skipped.join(', ')}`);
    return profiles;
  };

  const decodeBindings = (rows: readonly StoredBindingRow[]): StoredProfileBinding[] => {
    const bindings: StoredProfileBinding[] = [];
    const skipped: string[] = [];
    for (const row of rows) {
      try {
        bindings.push({ scope: scopeFromColumns(row.scope_kind, row.scope_ref), profileId: row.profile_id, updatedAt: row.updated_at });
      } catch (error) {
        skipped.push(`${String(row.scope_kind)}:${String(row.scope_ref)} (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    if (skipped.length > 0) warn(`[browser] skipped damaged browser_profile_bindings rows: ${skipped.join(', ')}`);
    return bindings;
  };

  return {
    listProfiles: async () =>
      decodeAll(database().prepare('SELECT * FROM browser_profiles ORDER BY created_at, profile_id').all() as StoredProfileRow[]),
    getProfile: async (profileId) => {
      const row = database().prepare('SELECT * FROM browser_profiles WHERE profile_id = ?').get(profileId) as
        | StoredProfileRow
        | undefined;
      return row === undefined ? null : (decodeAll([row])[0] ?? null);
    },
    insertProfile: async (profile) => {
      const owner = profile.owner === null ? null : scopeColumns(profile.owner);
      database()
        .prepare(
          `INSERT INTO browser_profiles (profile_id, name, kind, owner_kind, owner_ref, source_json, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          profile.profileId,
          profile.name,
          profile.kind,
          owner?.kind ?? null,
          owner?.ref ?? null,
          profile.source === null ? null : JSON.stringify(profile.source),
          profile.createdAt,
          profile.updatedAt,
        );
    },
    updateProfile: async (profileId, patch) => {
      const sets: string[] = [];
      const values: unknown[] = [];
      if (patch.name !== undefined) {
        sets.push('name = ?');
        values.push(patch.name);
      }
      if (patch.kind !== undefined) {
        sets.push('kind = ?');
        values.push(patch.kind);
      }
      if (patch.source !== undefined) {
        sets.push('source_json = ?');
        values.push(patch.source === null ? null : JSON.stringify(patch.source));
      }
      if (sets.length === 0) {
        return database().prepare('SELECT 1 FROM browser_profiles WHERE profile_id = ?').get(profileId) !== undefined;
      }
      const result = database()
        .prepare(`UPDATE browser_profiles SET ${sets.join(', ')}, updated_at = ? WHERE profile_id = ?`)
        .run(...values, now(), profileId);
      return result.changes > 0;
    },
    deleteProfileRows: async (profileId) => {
      const db = database();
      db.transaction(() => {
        db.prepare('DELETE FROM browser_profile_bindings WHERE profile_id = ?').run(profileId);
        db.prepare('DELETE FROM browser_profiles WHERE profile_id = ?').run(profileId);
        // PAN-6039 §6.4: a deleted profile's history goes with it.
        deleteHistoryForProfile(db, profileId);
        deleteClosedTabsForProfile(db, profileId);
      })();
      await sites.deleteProfileSiteRows(profileId);
    },
    listBindings: async () =>
      decodeBindings(
        database().prepare('SELECT * FROM browser_profile_bindings ORDER BY scope_kind, scope_ref').all() as StoredBindingRow[],
      ),
    getBinding: async (scope) => {
      const { kind, ref } = scopeColumns(scope);
      const row = database()
        .prepare('SELECT * FROM browser_profile_bindings WHERE scope_kind = ? AND scope_ref = ?')
        .get(kind, ref) as StoredBindingRow | undefined;
      return row === undefined ? null : (decodeBindings([row])[0] ?? null);
    },
    setBinding: async (scope, profileId) => {
      const { kind, ref } = scopeColumns(scope);
      database()
        .prepare(
          `INSERT INTO browser_profile_bindings (scope_kind, scope_ref, profile_id, updated_at) VALUES (?, ?, ?, ?)
           ON CONFLICT (scope_kind, scope_ref) DO UPDATE SET profile_id = excluded.profile_id, updated_at = excluded.updated_at`,
        )
        .run(kind, ref, profileId, now());
    },
    deleteBinding: async (scope) => {
      const { kind, ref } = scopeColumns(scope);
      database().prepare('DELETE FROM browser_profile_bindings WHERE scope_kind = ? AND scope_ref = ?').run(kind, ref);
    },
  };
}
