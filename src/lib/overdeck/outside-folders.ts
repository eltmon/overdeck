/**
 * PAN-7858: the folders outside of the home folder and the projects whose files
 * a person allowed Overdeck to show, in `overdeck.db`.
 *
 * This is the only module that reads or writes the table. It is not in
 * `config.yaml`, because the settings routes also take credentials that are not
 * a person's, and a sandboxed agent cannot read this database. The table is
 * created here the first time each database handle is used (as in
 * `project-personal.ts`).
 */
import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from './infra.js';

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    db.exec('CREATE TABLE IF NOT EXISTS `outside_folders` (`path` text PRIMARY KEY NOT NULL, `allowed_at` integer NOT NULL)');
    tableReady.add(db);
  }
  return db;
}

export function listOutsideFolders(): { path: string; allowedAt: number }[] {
  return database()
    .prepare('SELECT path, allowed_at AS allowedAt FROM outside_folders ORDER BY path')
    .all<{ path: string; allowedAt: number }>()
    .map(({ path, allowedAt }) => ({ path, allowedAt }));
}

/** A folder that is allowed already keeps the time of its first permission. */
export function addOutsideFolder(path: string, nowMs: number): void {
  database().prepare('INSERT OR IGNORE INTO outside_folders (path, allowed_at) VALUES (?, ?)').run(path, nowMs);
}

export function removeOutsideFolder(path: string): void {
  database().prepare('DELETE FROM outside_folders WHERE path = ?').run(path);
}
