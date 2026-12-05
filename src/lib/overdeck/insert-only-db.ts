/**
 * PAN-5879: an insert-only connection to overdeck.db for the Claude Code cost
 * hook (sync-sources/hooks/record-cost-event.ts), which runs synchronously on
 * every tool call.
 *
 * The shared door, getOverdeckDatabase in ./infra.ts, runs the init migration,
 * schema top-ups and `… WHERE x IS NULL` backfills on open. Those take the
 * shared write lock, and a hook connection would wait up to the driver's 5 s
 * busy timeout per statement while the dashboard holds it. This connection
 * runs none of them, so the hook takes the write lock only for its own
 * INSERT. The dashboard owns the schema.
 */
import { existsSync } from 'node:fs';
import { openDatabase, type SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabasePath } from './paths.js';

/**
 * Open overdeck.db for inserts only. Returns null when the database does not
 * exist yet: the hook never creates it, and its JSONL line stays the record.
 * The caller closes the connection.
 */
export function openOverdeckDatabaseForInsert(dbPath = getOverdeckDatabasePath()): SqliteDatabase | null {
  if (!existsSync(dbPath)) return null;
  const db = openDatabase(dbPath);
  db.pragma('foreign_keys = ON');
  db.pragma('synchronous = NORMAL');
  return db;
}
