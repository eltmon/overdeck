/**
 * Installed browser extensions and their per-profile state in `overdeck.db` (PAN-6048, PRD §5.3).
 *
 * `browser_extensions` has one row per installed extension (installs are machine-wide, D-4): its
 * source, current version and the manifest of that version. `browser_profile_extensions` has one
 * row per (profile, extension): on/off, pinned, and the optional permissions a person granted in
 * that profile (D-10). An extension with no row in a profile is off there.
 *
 * Same table pattern as `profile-store.ts`: tables created once per database handle with
 * `runSchemaTopUp`; rows decode one at a time and a damaged row is skipped with one warning per
 * read. Files live under `browserExtensionsDir()` (`~/.overdeck/browser/extensions`, mode 0700):
 * pristine copies in `store/` and `unpacked/`, per-profile prepared folders in
 * `prepared/<enc(profileId)>/`.
 */
import { createHash } from 'node:crypto';
import { chmod, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import {
  isBrowserExtensionId,
  type BrowserExtensionGrants,
  type BrowserExtensionSource,
} from '@overdeck/contracts';
import { getOverdeckDatabase, runSchemaTopUp } from '../../overdeck/infra.js';
import { browserHomeDir } from '../host-lock.js';
import { LOCAL_EXECUTION_HOST, partitionDirectory } from '../partitions.js';
import { BrowserExtensionError } from './errors.js';

const CREATE_BROWSER_EXTENSIONS =
  'CREATE TABLE IF NOT EXISTS `browser_extensions` (`extension_id` text PRIMARY KEY NOT NULL, `source` text NOT NULL, `source_path` text, `version` text NOT NULL, `manifest_json` text NOT NULL, `installed_at` integer NOT NULL, `updated_at` integer NOT NULL)';
const CREATE_BROWSER_PROFILE_EXTENSIONS =
  'CREATE TABLE IF NOT EXISTS `browser_profile_extensions` (`profile_id` text NOT NULL, `extension_id` text NOT NULL, `enabled` integer NOT NULL, `pinned` integer NOT NULL DEFAULT 0, `granted_json` text NOT NULL DEFAULT \'{"permissions":[],"hostPermissions":[]}\', `updated_at` integer NOT NULL, PRIMARY KEY (`profile_id`, `extension_id`))';

type Database = ReturnType<typeof getOverdeckDatabase>;
let ensured: Database | null = null;

function database(): Database {
  const db = getOverdeckDatabase();
  if (ensured !== db) {
    runSchemaTopUp(db, CREATE_BROWSER_EXTENSIONS);
    runSchemaTopUp(db, CREATE_BROWSER_PROFILE_EXTENSIONS);
    ensured = db;
  }
  return db;
}

// ── Directories ───────────────────────────────────────────────────────────

/** `~/.overdeck/browser/extensions`. */
export function browserExtensionsDir(): string {
  return join(browserHomeDir(), 'extensions');
}

/** The folder of one profile's prepared extensions: `prepared/<enc(profileId)>` under `root`. */
export function preparedProfileDirectory(root: string, profileId: string): string {
  return partitionDirectory(join(root, 'prepared'), profileId, LOCAL_EXECUTION_HOST);
}

/**
 * The pristine folder of an install: `store/<id>/<version>` for a Web Store install,
 * `unpacked/<first 32 hex of sha256(sourcePath)>` for an unpacked one (PRD glossary).
 */
/**
 * Chromium's extension version rule: one to four dot-separated integers, each 0 to 65535. A Web
 * Store install's version becomes a folder name, so nothing else may reach a path (NFR-3).
 */
export function isValidExtensionVersion(version: string): boolean {
  const parts = version.split('.');
  return parts.length >= 1 && parts.length <= 4 && parts.every((part) => /^\d{1,5}$/.test(part) && Number(part) <= 65535);
}

export function pristineExtensionDirectory(root: string, install: Pick<StoredExtension, 'extensionId' | 'source' | 'sourcePath' | 'version'>): string {
  if (install.source === 'unpacked') {
    return join(root, 'unpacked', createHash('sha256').update(install.sourcePath ?? install.extensionId).digest('hex').slice(0, 32));
  }
  if (!isValidExtensionVersion(install.version)) throw new BrowserExtensionError('manifest_invalid', `The version ${JSON.stringify(install.version)} is not valid.`);
  return join(root, 'store', install.extensionId, install.version);
}

/** Creates `browserExtensionsDir()` with mode 0700, as profile directories are. */
export async function ensureBrowserExtensionsDir(root: string = browserExtensionsDir()): Promise<string> {
  await mkdir(root, { recursive: true, mode: 0o700 });
  await chmod(root, 0o700);
  return root;
}

// ── Rows ──────────────────────────────────────────────────────────────────

export const EMPTY_EXTENSION_GRANTS: BrowserExtensionGrants = { permissions: [], hostPermissions: [] };

export interface StoredExtension {
  readonly extensionId: string;
  readonly source: BrowserExtensionSource;
  /** The folder an unpacked extension was loaded from; null for Web Store installs. */
  readonly sourcePath: string | null;
  readonly version: string;
  /** The parsed `manifest.json` of the installed version. */
  readonly manifest: Readonly<Record<string, unknown>>;
  readonly installedAt: number;
  readonly updatedAt: number;
}

export interface StoredProfileExtension {
  readonly profileId: string;
  readonly extensionId: string;
  readonly enabled: boolean;
  readonly pinned: boolean;
  readonly granted: BrowserExtensionGrants;
  readonly updatedAt: number;
}

export interface ProfileExtensionPatch {
  readonly enabled?: boolean;
  readonly pinned?: boolean;
  readonly granted?: BrowserExtensionGrants;
}

interface ExtensionRow {
  readonly extension_id: string;
  readonly source: string;
  readonly source_path: string | null;
  readonly version: string;
  readonly manifest_json: string;
  readonly installed_at: number;
  readonly updated_at: number;
}

interface ProfileExtensionRow {
  readonly profile_id: string;
  readonly extension_id: string;
  readonly enabled: number;
  readonly pinned: number;
  readonly granted_json: string;
  readonly updated_at: number;
}

const SOURCES: readonly string[] = ['webstore', 'unpacked'];

const isStringArray = (value: unknown): value is string[] =>
  Array.isArray(value) && value.every((entry) => typeof entry === 'string');

/** Decodes one `browser_extensions` row; throws with the reason when it is damaged. */
export function decodeExtensionRow(row: ExtensionRow): StoredExtension {
  if (!isBrowserExtensionId(row.extension_id)) throw new Error('extension_id is not an extension id');
  if (!SOURCES.includes(row.source)) throw new Error(`unknown source ${String(row.source)}`);
  if (row.source_path !== null && typeof row.source_path !== 'string') throw new Error('source_path is not text');
  if (typeof row.version !== 'string' || row.version === '') throw new Error('version is empty');
  let manifest: unknown;
  try {
    manifest = JSON.parse(row.manifest_json);
  } catch {
    throw new Error('manifest_json is not JSON');
  }
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) {
    throw new Error('manifest_json is not an object');
  }
  if (typeof row.installed_at !== 'number' || typeof row.updated_at !== 'number') throw new Error('timestamps are not numbers');
  return {
    extensionId: row.extension_id,
    source: row.source as BrowserExtensionSource,
    sourcePath: row.source_path,
    version: row.version,
    manifest: manifest as Record<string, unknown>,
    installedAt: row.installed_at,
    updatedAt: row.updated_at,
  };
}

function decodeGrants(text: string): BrowserExtensionGrants {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    throw new Error('granted_json is not JSON');
  }
  const grants = value as Record<string, unknown> | null;
  if (typeof grants !== 'object' || grants === null || !isStringArray(grants.permissions) || !isStringArray(grants.hostPermissions)) {
    throw new Error('granted_json is not a grant list');
  }
  return { permissions: grants.permissions, hostPermissions: grants.hostPermissions };
}

/** Decodes one `browser_profile_extensions` row; throws with the reason when it is damaged. */
export function decodeProfileExtensionRow(row: ProfileExtensionRow): StoredProfileExtension {
  if (typeof row.profile_id !== 'string' || row.profile_id === '') throw new Error('profile_id is empty');
  if (!isBrowserExtensionId(row.extension_id)) throw new Error('extension_id is not an extension id');
  if ((row.enabled !== 0 && row.enabled !== 1) || (row.pinned !== 0 && row.pinned !== 1)) {
    throw new Error('enabled or pinned is not 0 or 1');
  }
  if (typeof row.updated_at !== 'number') throw new Error('updated_at is not a number');
  return {
    profileId: row.profile_id,
    extensionId: row.extension_id,
    enabled: row.enabled === 1,
    pinned: row.pinned === 1,
    granted: decodeGrants(row.granted_json),
    updatedAt: row.updated_at,
  };
}

// ── Store ─────────────────────────────────────────────────────────────────

export interface ExtensionInstallStore {
  /** Every install, oldest first; damaged rows are skipped with one warning. */
  readonly listInstalls: () => Promise<StoredExtension[]>;
  readonly getInstall: (extensionId: string) => Promise<StoredExtension | null>;
  /** Inserts an install, or replaces its source, version and manifest (an update) keeping `installedAt`. */
  readonly putInstall: (install: StoredExtension) => Promise<void>;
  /** Deletes the install and its row in every profile. */
  readonly deleteInstall: (extensionId: string) => Promise<void>;
  /** One profile's rows, or every profile's when `profileId` is omitted; damaged rows are skipped with one warning. */
  readonly listProfileStates: (profileId?: string) => Promise<StoredProfileExtension[]>;
  readonly getProfileState: (profileId: string, extensionId: string) => Promise<StoredProfileExtension | null>;
  /** Writes the patched fields; a new row starts off, unpinned and with no grants. */
  readonly setProfileState: (profileId: string, extensionId: string, patch: ProfileExtensionPatch) => Promise<StoredProfileExtension>;
  /** Deletes every row of one profile (the profile was deleted). */
  readonly deleteProfileRows: (profileId: string) => Promise<void>;
}

export interface ExtensionInstallStoreOptions {
  readonly now?: () => number;
  readonly warn?: (message: string) => void;
}

const defaultWarn = (message: string) => console.warn(message);

export function createSqliteExtensionInstallStore(options: ExtensionInstallStoreOptions = {}): ExtensionInstallStore {
  const now = options.now ?? Date.now;
  const warn = options.warn ?? defaultWarn;

  const decodeInstalls = (rows: readonly ExtensionRow[]): StoredExtension[] => {
    const installs: StoredExtension[] = [];
    const skipped: string[] = [];
    for (const row of rows) {
      try {
        installs.push(decodeExtensionRow(row));
      } catch (error) {
        skipped.push(`${String(row.extension_id)} (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    if (skipped.length > 0) warn(`[browser] skipped damaged browser_extensions rows: ${skipped.join(', ')}`);
    return installs;
  };

  const decodeStates = (rows: readonly ProfileExtensionRow[]): StoredProfileExtension[] => {
    const states: StoredProfileExtension[] = [];
    const skipped: string[] = [];
    for (const row of rows) {
      try {
        states.push(decodeProfileExtensionRow(row));
      } catch (error) {
        skipped.push(`${String(row.profile_id)}/${String(row.extension_id)} (${error instanceof Error ? error.message : String(error)})`);
      }
    }
    if (skipped.length > 0) warn(`[browser] skipped damaged browser_profile_extensions rows: ${skipped.join(', ')}`);
    return states;
  };

  const getProfileState = async (profileId: string, extensionId: string): Promise<StoredProfileExtension | null> => {
    const row = database()
      .prepare('SELECT * FROM browser_profile_extensions WHERE profile_id = ? AND extension_id = ?')
      .get(profileId, extensionId) as ProfileExtensionRow | undefined;
    return row === undefined ? null : (decodeStates([row])[0] ?? null);
  };

  return {
    listInstalls: async () =>
      decodeInstalls(database().prepare('SELECT * FROM browser_extensions ORDER BY installed_at, extension_id').all() as ExtensionRow[]),
    getInstall: async (extensionId) => {
      const row = database().prepare('SELECT * FROM browser_extensions WHERE extension_id = ?').get(extensionId) as
        | ExtensionRow
        | undefined;
      return row === undefined ? null : (decodeInstalls([row])[0] ?? null);
    },
    putInstall: async (install) => {
      database()
        .prepare(
          `INSERT INTO browser_extensions (extension_id, source, source_path, version, manifest_json, installed_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (extension_id) DO UPDATE SET source = excluded.source, source_path = excluded.source_path,
             version = excluded.version, manifest_json = excluded.manifest_json, updated_at = excluded.updated_at`,
        )
        .run(
          install.extensionId,
          install.source,
          install.sourcePath,
          install.version,
          JSON.stringify(install.manifest),
          install.installedAt,
          install.updatedAt,
        );
    },
    deleteInstall: async (extensionId) => {
      const db = database();
      db.transaction(() => {
        db.prepare('DELETE FROM browser_profile_extensions WHERE extension_id = ?').run(extensionId);
        db.prepare('DELETE FROM browser_extensions WHERE extension_id = ?').run(extensionId);
      })();
    },
    listProfileStates: async (profileId) => {
      const db = database();
      const rows = (
        profileId === undefined
          ? db.prepare('SELECT * FROM browser_profile_extensions ORDER BY profile_id, extension_id').all()
          : db.prepare('SELECT * FROM browser_profile_extensions WHERE profile_id = ? ORDER BY extension_id').all(profileId)
      ) as unknown as ProfileExtensionRow[];
      return decodeStates(rows);
    },
    getProfileState,
    setProfileState: async (profileId, extensionId, patch) => {
      const current = await getProfileState(profileId, extensionId);
      const next: StoredProfileExtension = {
        profileId,
        extensionId,
        enabled: patch.enabled ?? current?.enabled ?? false,
        pinned: patch.pinned ?? current?.pinned ?? false,
        granted: patch.granted ?? current?.granted ?? EMPTY_EXTENSION_GRANTS,
        updatedAt: now(),
      };
      database()
        .prepare(
          `INSERT INTO browser_profile_extensions (profile_id, extension_id, enabled, pinned, granted_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT (profile_id, extension_id) DO UPDATE SET enabled = excluded.enabled, pinned = excluded.pinned,
             granted_json = excluded.granted_json, updated_at = excluded.updated_at`,
        )
        .run(
          profileId,
          extensionId,
          next.enabled ? 1 : 0,
          next.pinned ? 1 : 0,
          JSON.stringify({ permissions: next.granted.permissions, hostPermissions: next.granted.hostPermissions }),
          next.updatedAt,
        );
      return next;
    },
    deleteProfileRows: async (profileId) => {
      database().prepare('DELETE FROM browser_profile_extensions WHERE profile_id = ?').run(profileId);
    },
  };
}
