/**
 * The init migration of overdeck.db, for both creators: the server boot
 * (`scripts/create-overdeck-db.ts`) and `getOverdeckDatabase` (`infra.ts`).
 *
 * PAN-8277: all statements run in one transaction. On their own each one is a
 * commit with its own `fsync` (about 120 commits), which took longer than
 * `pan up` waits on a slow disk, and a creation that was cut off left some of
 * the tables behind, so that every later start failed.
 */
import { readFileSync } from 'node:fs';

import type { SqliteDatabase } from '../database/driver.js';
import { OVERDECK_MIGRATION_PATH } from './paths.js';

function hasEventsTable(db: SqliteDatabase): boolean {
  // PAN-3917: the sentinel used to be the `agents` table, but the pipeline-state
  // mirror tables (agents, review_status, ...) are dropped by
  // dropPipelineStateMirrorTables (infra.ts). `events` is drizzle-owned and never
  // dropped, so it stays a valid fresh-vs-existing signal.
  return db.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'events'`).get() !== undefined;
}

/** Creates all tables in one transaction. False when `events` exists: the database is there already. */
export function applyOverdeckInitMigration(db: SqliteDatabase, migrationPath = OVERDECK_MIGRATION_PATH): boolean {
  // Without a transaction first: every `pan` command opens the database and must take no write lock.
  if (hasEventsTable(db)) return false;

  return db.transaction(() => {
    // Another process may have created the tables while this one waited for the write lock.
    if (hasEventsTable(db)) return false;
    for (const statement of readFileSync(migrationPath, 'utf8').split('--> statement-breakpoint')) {
      const trimmed = statement.trim();
      if (trimmed) db.exec(trimmed);
    }
    return true;
  })();
}
