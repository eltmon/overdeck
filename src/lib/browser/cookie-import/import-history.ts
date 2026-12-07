/**
 * Cookie-import history in `overdeck.db` (PAN-6045 PRD §5.9, D-11). Each finished import adds a
 * row: user data (epic D7) that Settings reads for its "last import" line and the new-tab hint
 * reads to stop offering an import a profile already had. Only the newest 50 rows are kept.
 * Deleting a profile keeps its rows: they are history. Rows hold counts and labels, never a cookie.
 *
 * `infra.ts` is at its size cap, so this module creates its table itself, once per database
 * handle, with the idempotent `runSchemaTopUp` (as tab-store.ts does).
 */
import type { BrowserCookieImportRecord } from '@overdeck/contracts';

import { getOverdeckDatabase, runSchemaTopUp } from '../../overdeck/infra.js';

const CREATE_BROWSER_COOKIE_IMPORTS =
  'CREATE TABLE IF NOT EXISTS `browser_cookie_imports` (`id` integer PRIMARY KEY AUTOINCREMENT, `profile_id` text NOT NULL, `profile_name` text NOT NULL, `source_label` text NOT NULL, `imported` integer NOT NULL, `skipped` integer NOT NULL, `created_at` integer NOT NULL)';

export const COOKIE_IMPORT_HISTORY_LIMIT = 50;

type Database = ReturnType<typeof getOverdeckDatabase>;
let ensured: Database | null = null;

function database(): Database {
  const db = getOverdeckDatabase();
  if (ensured !== db) {
    runSchemaTopUp(db, CREATE_BROWSER_COOKIE_IMPORTS);
    ensured = db;
  }
  return db;
}

interface ImportRow {
  readonly profile_id: string;
  readonly profile_name: string;
  readonly source_label: string;
  readonly imported: number;
  readonly skipped: number;
  readonly created_at: number;
}

export interface CookieImportEntry {
  readonly profileId: string;
  readonly profileName: string;
  readonly sourceLabel: string;
  readonly imported: number;
  readonly skipped: number;
}

/** Adds one finished import and drops all but the newest 50. */
export async function recordImport(entry: CookieImportEntry, now: number = Date.now()): Promise<void> {
  const db = database();
  db.prepare(
    'INSERT INTO browser_cookie_imports (profile_id, profile_name, source_label, imported, skipped, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(entry.profileId, entry.profileName, entry.sourceLabel, entry.imported, entry.skipped, now);
  db.prepare('DELETE FROM browser_cookie_imports WHERE id NOT IN (SELECT id FROM browser_cookie_imports ORDER BY id DESC LIMIT ?)').run(
    COOKIE_IMPORT_HISTORY_LIMIT,
  );
}

/** The newest import, or null when there is none. */
export async function lastImport(): Promise<BrowserCookieImportRecord | null> {
  const row = database()
    .prepare('SELECT profile_id, profile_name, source_label, imported, skipped, created_at FROM browser_cookie_imports ORDER BY id DESC LIMIT 1')
    .get() as ImportRow | undefined;
  if (row === undefined) return null;
  return {
    profileId: row.profile_id,
    profileName: row.profile_name,
    sourceLabel: row.source_label,
    imported: row.imported,
    skipped: row.skipped,
    importedAt: new Date(row.created_at).toISOString(),
  };
}

/** Each profile id with at least one import in history, once. */
export async function importedProfileIds(): Promise<ReadonlyArray<string>> {
  const rows = database().prepare('SELECT DISTINCT profile_id FROM browser_cookie_imports ORDER BY profile_id').all() as ReadonlyArray<{
    readonly profile_id: string;
  }>;
  return rows.map((row) => row.profile_id);
}
