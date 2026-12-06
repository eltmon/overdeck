/**
 * Browser history in `overdeck.db` (PAN-6039 WI-12, D-7, §6.4, FR-3). One row per (project,
 * profile, URL): a revisit counts up `visit_count` and moves `last_visited_at`. At most 50 000
 * rows; going over deletes the 1000 oldest. Ephemeral profiles (incognito included) are never
 * recorded, and deleting a profile deletes its history (`deleteProfileRows` calls
 * `deleteHistoryForProfile`).
 *
 * Like tab-store.ts, the module creates its table with the idempotent `runSchemaTopUp` because
 * `infra.ts` is at its size cap.
 */
import { randomUUID } from 'node:crypto';

import {
  BrowserHistoryEntry,
  INCOGNITO_BROWSER_PROFILE_ID,
  type BrowserHistoryPage,
  type BrowserTabOwner,
} from '@overdeck/contracts';
import { Option, Schema } from 'effect';

import { getOverdeckDatabase, runSchemaTopUp } from '../overdeck/infra.js';

export const HISTORY_MAX_ROWS = 50_000;
export const HISTORY_PRUNE_ROWS = 1_000;
export const HISTORY_PAGE_DEFAULT = 50;
export const HISTORY_PAGE_MAX = 200;

const SCHEMA = [
  'CREATE TABLE IF NOT EXISTS `browser_history` (`entry_id` text PRIMARY KEY NOT NULL, `project_key` text, `profile_id` text NOT NULL, `url` text NOT NULL, `title` text NOT NULL DEFAULT \'\', `visit_count` integer NOT NULL DEFAULT 1, `last_visited_at` integer NOT NULL)',
  'CREATE UNIQUE INDEX IF NOT EXISTS `browser_history_identity` ON `browser_history` (coalesce(`project_key`, \'\'), `profile_id`, `url`)',
  'CREATE INDEX IF NOT EXISTS `browser_history_recent` ON `browser_history` (`last_visited_at`)',
];

type Database = ReturnType<typeof getOverdeckDatabase>;
let ensured: Database | null = null;

/** Creates the history table on this database handle if it is missing. */
export function ensureHistoryTable(db: Database): void {
  if (ensured === db) return;
  for (const statement of SCHEMA) runSchemaTopUp(db, statement);
  ensured = db;
}

function database(): Database {
  const db = getOverdeckDatabase();
  ensureHistoryTable(db);
  return db;
}

/** Deletes a profile's history; P8's `deleteProfileRows` calls it. */
export function deleteHistoryForProfile(db: Database, profileId: string): void {
  ensureHistoryTable(db);
  db.prepare('DELETE FROM browser_history WHERE profile_id = ?').run(profileId);
}

interface HistoryRow {
  readonly entry_id: string;
  readonly project_key: string | null;
  readonly profile_id: string;
  readonly url: string;
  readonly title: string;
  readonly visit_count: number;
  readonly last_visited_at: number;
}

const toEntry = (row: HistoryRow): BrowserHistoryEntry => ({
  entryId: row.entry_id,
  url: row.url,
  title: row.title,
  projectKey: row.project_key,
  profileId: row.profile_id,
  visitCount: row.visit_count,
  lastVisitedAt: new Date(row.last_visited_at).toISOString(),
  favicon: null,
});

export interface HistoryVisit {
  readonly projectKey: string | null;
  readonly profileId: string;
  readonly url: string;
  readonly title: string;
}

export interface HistoryQuery {
  /** Absent: every project. */
  readonly project?: string;
  /** Matches the URL or the title, case-insensitive. */
  readonly q?: string;
  readonly order?: 'recent' | 'frequent';
  readonly limit?: number;
  readonly cursor?: string;
}

export interface HistoryStore {
  /** Counts one visit; `titleOnly` updates the title of the latest visit without counting. */
  readonly record: (visit: HistoryVisit, options?: { readonly titleOnly?: boolean }) => Promise<void>;
  readonly list: (query?: HistoryQuery) => Promise<BrowserHistoryPage>;
  /** Deletes one entry and returns it (for Undo), or null when it does not exist. */
  readonly remove: (entryId: string) => Promise<BrowserHistoryEntry | null>;
  /** Deletes the project's entries, or every entry; returns how many. */
  readonly clear: (project?: string) => Promise<number>;
  /** Puts back an entry `remove` returned. */
  readonly restore: (entry: BrowserHistoryEntry) => Promise<BrowserHistoryEntry>;
}

const escapeLike = (text: string) => text.replace(/[\\%_]/g, (match) => `\\${match}`);

export function createSqliteHistoryStore(
  options: { readonly now?: () => number; readonly maxRows?: number; readonly pruneRows?: number } = {},
): HistoryStore {
  const now = options.now ?? Date.now;
  const maxRows = options.maxRows ?? HISTORY_MAX_ROWS;
  const pruneRows = options.pruneRows ?? HISTORY_PRUNE_ROWS;
  const find = (db: Database, visit: HistoryVisit) =>
    db
      .prepare("SELECT * FROM browser_history WHERE coalesce(project_key, '') = coalesce(?, '') AND profile_id = ? AND url = ?")
      .get(visit.projectKey, visit.profileId, visit.url) as HistoryRow | undefined;
  return {
    record: async (visit, recordOptions = {}) => {
      const db = database();
      db.transaction(() => {
        const existing = find(db, visit);
        if (existing) {
          if (recordOptions.titleOnly) {
            db.prepare('UPDATE browser_history SET title = ? WHERE entry_id = ?').run(visit.title, existing.entry_id);
          } else {
            db.prepare('UPDATE browser_history SET title = ?, visit_count = visit_count + 1, last_visited_at = ? WHERE entry_id = ?').run(
              visit.title || existing.title,
              now(),
              existing.entry_id,
            );
          }
          return;
        }
        if (recordOptions.titleOnly) return;
        db.prepare(
          'INSERT INTO browser_history (entry_id, project_key, profile_id, url, title, visit_count, last_visited_at) VALUES (?, ?, ?, ?, ?, 1, ?)',
        ).run(randomUUID(), visit.projectKey, visit.profileId, visit.url, visit.title, now());
        const { count } = db.prepare('SELECT count(*) AS count FROM browser_history').get() as { count: number };
        if (count > maxRows) {
          db.prepare(
            'DELETE FROM browser_history WHERE entry_id IN (SELECT entry_id FROM browser_history ORDER BY last_visited_at ASC LIMIT ?)',
          ).run(pruneRows);
        }
      })();
    },
    list: async (query = {}) => {
      const where: string[] = [];
      const values: unknown[] = [];
      if (query.project !== undefined) {
        where.push('project_key = ?');
        values.push(query.project);
      }
      if (query.q !== undefined && query.q.trim() !== '') {
        const like = `%${escapeLike(query.q.trim().toLowerCase())}%`;
        where.push("(lower(url) LIKE ? ESCAPE '\\' OR lower(title) LIKE ? ESCAPE '\\')");
        values.push(like, like);
      }
      const limit = Math.min(HISTORY_PAGE_MAX, Math.max(1, Math.floor(query.limit ?? HISTORY_PAGE_DEFAULT)));
      const offset = Math.max(0, Number.parseInt(query.cursor ?? '0', 10) || 0);
      const order = query.order === 'frequent' ? 'visit_count DESC, last_visited_at DESC' : 'last_visited_at DESC';
      const rows = database()
        .prepare(
          `SELECT * FROM browser_history ${where.length > 0 ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY ${order}, entry_id LIMIT ? OFFSET ?`,
        )
        .all(...values, limit + 1, offset) as HistoryRow[];
      return {
        entries: rows.slice(0, limit).map(toEntry),
        nextCursor: rows.length > limit ? String(offset + limit) : null,
      };
    },
    remove: async (entryId) => {
      const db = database();
      const row = db.prepare('SELECT * FROM browser_history WHERE entry_id = ?').get(entryId) as HistoryRow | undefined;
      if (!row) return null;
      db.prepare('DELETE FROM browser_history WHERE entry_id = ?').run(entryId);
      return toEntry(row);
    },
    clear: async (project) => {
      const result =
        project === undefined
          ? database().prepare('DELETE FROM browser_history').run()
          : database().prepare('DELETE FROM browser_history WHERE project_key = ?').run(project);
      return result.changes;
    },
    restore: async (entry) => {
      database()
        .prepare(
          `INSERT OR REPLACE INTO browser_history (entry_id, project_key, profile_id, url, title, visit_count, last_visited_at)
           VALUES (?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(entry.entryId, entry.projectKey, entry.profileId, entry.url, entry.title, entry.visitCount, Date.parse(entry.lastVisitedAt));
      return entry;
    },
  };
}

const decodeEntry = Schema.decodeUnknownOption(BrowserHistoryEntry);

/** A request body as a history entry, or null when it is not one. */
export const parseHistoryEntry = (value: unknown): BrowserHistoryEntry | null => {
  const decoded = decodeEntry(value);
  return Option.isSome(decoded) && !Number.isNaN(Date.parse(decoded.value.lastVisitedAt)) ? decoded.value : null;
};

/** What the host reports for a page load the history may record. */
export interface HistoryPageVisit {
  readonly owner: BrowserTabOwner;
  readonly profileId: string;
  readonly url: string;
  readonly title: string;
  readonly titleOnly?: boolean;
}

export interface HistoryRecorderDeps {
  readonly store: HistoryStore;
  /** D-7: the owner's project key, or null. */
  readonly projectForOwner: (owner: BrowserTabOwner) => Promise<string | null>;
  /** P8: whether a profile keeps nothing (`kind === 'ephemeral'`). */
  readonly isEphemeral: (profileId: string) => Promise<boolean>;
}

/** Records a page visit unless its profile is ephemeral (D-7). */
export function createHistoryRecorder(deps: HistoryRecorderDeps): (visit: HistoryPageVisit) => Promise<void> {
  return async (visit) => {
    if (visit.profileId === INCOGNITO_BROWSER_PROFILE_ID || (await deps.isEphemeral(visit.profileId))) return;
    const projectKey = await deps.projectForOwner(visit.owner);
    await deps.store.record(
      { projectKey, profileId: visit.profileId, url: visit.url, title: visit.title },
      visit.titleOnly ? { titleOnly: true } : {},
    );
  };
}
