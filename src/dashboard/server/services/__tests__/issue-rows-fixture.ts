/** `cache.db` for tests of the kept issues, in memory. */
import { openDatabase, type SqliteDatabase } from '../../../../lib/database/driver.js';
import { KeptIssueRows } from '../kept-issue-rows.js';

export const API_CACHE_TABLE = `CREATE TABLE api_cache (
  tracker TEXT NOT NULL, cache_key TEXT NOT NULL, data TEXT NOT NULL, etag TEXT, last_modified TEXT,
  last_fetched_at TEXT NOT NULL, last_updated_at TEXT NOT NULL, ttl_seconds INTEGER NOT NULL, PRIMARY KEY (tracker, cache_key)
)`;

export function issueRowsInMemory(): { db: SqliteDatabase; rows: KeptIssueRows } {
  const db = openDatabase(':memory:');
  db.exec(API_CACHE_TABLE);
  return { db, rows: new KeptIssueRows(db) };
}

/** An entry as versions before PAN-7559 wrote it. */
export function putOldEntry(db: SqliteDatabase, key: string, data: unknown, etag?: string, at = '2026-12-01T00:00:00.000Z'): void {
  db.prepare(`INSERT OR REPLACE INTO api_cache VALUES ('github', ?, ?, ?, NULL, ?, ?, 60)`).run(key, JSON.stringify(data), etag ?? null, at, at);
}
