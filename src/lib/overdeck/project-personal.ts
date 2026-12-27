/**
 * PAN-7679: what the operator prefers and uses, per project, in `overdeck.db`
 * (`project_personal`): the star and the time of the last use.
 *
 * This is the only module that reads or writes the table. A row is keyed by the
 * project's registry key, so a display rename keeps it, and `pan project
 * rename-key` moves it (`project-key-rename.ts`). A removed project keeps its
 * row, so its star returns when the project is added again. There is no person
 * column: only the operator's own sessions reach the routes that write here.
 *
 * The table is created here, idempotently, the first time each database handle
 * is used (the `agent-question-records.ts` pattern).
 */
import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from './infra.js';

export interface ProjectPersonalRow {
  key: string;
  starredAtMs: number | null;
  lastUsedAtMs: number | null;
}

/** A project in steady use is written at most once in this time. */
const USE_WRITE_INTERVAL_MS = 60_000;

const CREATE_TABLE =
  'CREATE TABLE IF NOT EXISTS `project_personal` (`project_key` text PRIMARY KEY NOT NULL, `starred_at` integer, `last_used_at` integer)';

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLE);
    tableReady.add(db);
  }
  return db;
}

export function listProjectPersonal(): ProjectPersonalRow[] {
  return database()
    .prepare('SELECT project_key AS key, starred_at AS starredAtMs, last_used_at AS lastUsedAtMs FROM project_personal ORDER BY project_key')
    .all<{ key: string; starredAtMs: number | null; lastUsedAtMs: number | null }>()
    .map(({ key, starredAtMs, lastUsedAtMs }) => ({ key, starredAtMs, lastUsedAtMs }));
}

/** Starring a starred project keeps the time of its first star. */
export function setProjectStar(key: string, starred: boolean, nowMs: number): void {
  if (starred) {
    database().prepare(`
      INSERT INTO project_personal (project_key, starred_at) VALUES (?, ?)
      ON CONFLICT (project_key) DO UPDATE SET starred_at = COALESCE(starred_at, excluded.starred_at)
    `).run(key, nowMs);
  } else {
    database().prepare('UPDATE project_personal SET starred_at = NULL WHERE project_key = ?').run(key);
  }
}

/** Stamps the last use; a row stamped less than a minute ago is left alone. */
export function noteProjectsUsed(keys: readonly string[], nowMs: number): void {
  if (keys.length === 0) return;
  const stamp = database().prepare(`
    INSERT INTO project_personal (project_key, last_used_at) VALUES (?, ?)
    ON CONFLICT (project_key) DO UPDATE SET last_used_at = excluded.last_used_at
    WHERE last_used_at IS NULL OR last_used_at <= excluded.last_used_at - ${USE_WRITE_INTERVAL_MS}
  `);
  for (const key of keys) stamp.run(key, nowMs);
}
