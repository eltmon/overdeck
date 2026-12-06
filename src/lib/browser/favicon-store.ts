/**
 * Captured favicons per origin in `overdeck.db` (PAN-6039 WI-13, §6.4, FR-13): 32×32 PNG data
 * URLs the tab strip, history, omnibox and new-tab page show. At most 5000 rows; going over
 * deletes the oldest. Ephemeral profiles never write here (tab-favicon.ts).
 */
import { getOverdeckDatabase, runSchemaTopUp } from '../overdeck/infra.js';

export const FAVICON_MAX_ROWS = 5_000;

const CREATE = 'CREATE TABLE IF NOT EXISTS `browser_favicons` (`origin` text PRIMARY KEY NOT NULL, `data_url` text NOT NULL, `updated_at` integer NOT NULL)';

type Database = ReturnType<typeof getOverdeckDatabase>;
let ensured: Database | null = null;

function database(): Database {
  const db = getOverdeckDatabase();
  if (ensured !== db) {
    runSchemaTopUp(db, CREATE);
    ensured = db;
  }
  return db;
}

export interface FaviconStore {
  readonly get: (origin: string) => Promise<string | null>;
  /** The stored favicons of these origins (missing ones are left out). */
  readonly getMany: (origins: readonly string[]) => Promise<ReadonlyMap<string, string>>;
  readonly set: (origin: string, dataUrl: string) => Promise<void>;
}

export function createSqliteFaviconStore(options: { readonly now?: () => number; readonly maxRows?: number } = {}): FaviconStore {
  const now = options.now ?? Date.now;
  const maxRows = options.maxRows ?? FAVICON_MAX_ROWS;
  return {
    get: async (origin) =>
      (database().prepare('SELECT data_url FROM browser_favicons WHERE origin = ?').get(origin) as { data_url: string } | undefined)
        ?.data_url ?? null,
    getMany: async (origins) => {
      const unique = [...new Set(origins)];
      if (unique.length === 0) return new Map();
      const rows = database()
        .prepare(`SELECT origin, data_url FROM browser_favicons WHERE origin IN (${unique.map(() => '?').join(', ')})`)
        .all(...unique) as Array<{ origin: string; data_url: string }>;
      return new Map(rows.map((row) => [row.origin, row.data_url]));
    },
    set: async (origin, dataUrl) => {
      const db = database();
      db.prepare('INSERT OR REPLACE INTO browser_favicons (origin, data_url, updated_at) VALUES (?, ?, ?)').run(origin, dataUrl, now());
      const { count } = db.prepare('SELECT count(*) AS count FROM browser_favicons').get() as { count: number };
      if (count > maxRows) {
        db.prepare('DELETE FROM browser_favicons WHERE origin IN (SELECT origin FROM browser_favicons ORDER BY updated_at ASC LIMIT ?)').run(
          count - maxRows,
        );
      }
    },
  };
}
