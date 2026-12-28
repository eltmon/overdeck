/**
 * PAN-7685: when each person last looked at a project's page, in `overdeck.db`
 * (`project_seen`). This is the only module that reads or writes the table.
 *
 * A row has two clocks. `looked_at` is the server time of the last look and
 * decides what one visit is: a visit ends `VISIT_GAP_MS` after its last look.
 * `seen_to` is the time up to which the answer on the screen was complete, and
 * merges are counted from it. The first look of the next visit copies both to
 * `before_at` and `before_to`, so the page keeps its news for the whole visit.
 *
 * A row is keyed by person and registry key, so a display rename keeps it, and
 * `pan project rename-key` moves it (`project-key-rename.ts`). A removed
 * project keeps its row. For display only: no decision, merge or review reads it.
 *
 * The table is created here, idempotently, the first time each database handle
 * is used (the `project-personal.ts` pattern).
 */
import type { SqliteDatabase } from '../database/driver.js';
import type { SocialPrincipalKey } from '../teams/team-social.js';
import { getOverdeckDatabase } from './infra.js';

/** A visit ends this long after its last look. */
export const VISIT_GAP_MS = 30 * 60_000;

export interface SeenSince {
  lookedAtMs: number;
  seenToMs: number;
}

export interface ProjectSeenRow extends SeenSince {
  key: string;
  /** The last look of the visit before this one; null during the first visit. */
  before: SeenSince | null;
}

const CREATE_TABLE =
  'CREATE TABLE IF NOT EXISTS `project_seen` (`person` text NOT NULL, `project_key` text NOT NULL, `looked_at` integer NOT NULL, `seen_to` integer NOT NULL, `before_at` integer, `before_to` integer, PRIMARY KEY (`person`, `project_key`))';

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLE);
    tableReady.add(db);
  }
  return db;
}

export function listProjectSeen(person: SocialPrincipalKey): ProjectSeenRow[] {
  return database()
    .prepare('SELECT project_key AS key, looked_at AS lookedAtMs, seen_to AS seenToMs, before_at AS beforeAtMs, before_to AS beforeToMs FROM project_seen WHERE person = ? ORDER BY project_key')
    .all<{ key: string; lookedAtMs: number; seenToMs: number; beforeAtMs: number | null; beforeToMs: number | null }>(person)
    .map(({ key, lookedAtMs, seenToMs, beforeAtMs, beforeToMs }) => ({
      key,
      lookedAtMs,
      seenToMs,
      before: beforeAtMs === null || beforeToMs === null ? null : { lookedAtMs: beforeAtMs, seenToMs: beforeToMs },
    }));
}

/**
 * Stores a look at an answer that was complete up to `seenToMs`. That time never moves back and is never after `nowMs`.
 * The right sides of the UPDATE see the row as it was, so one statement shifts the visit and stores the look.
 */
export function noteProjectSeen(person: SocialPrincipalKey, key: string, seenToMs: number, nowMs: number): void {
  database().prepare(`
    INSERT INTO project_seen (person, project_key, looked_at, seen_to) VALUES (?, ?, ?, ?)
    ON CONFLICT (person, project_key) DO UPDATE SET
      before_at = CASE WHEN looked_at <= excluded.looked_at - ${VISIT_GAP_MS} THEN looked_at ELSE before_at END,
      before_to = CASE WHEN looked_at <= excluded.looked_at - ${VISIT_GAP_MS} THEN seen_to ELSE before_to END,
      looked_at = excluded.looked_at,
      seen_to = MAX(seen_to, excluded.seen_to)
  `).run(person, key, nowMs, Math.min(seenToMs, nowMs));
}

/** What the project page counts from: the visit before this one, or the last look once that visit is over. */
export function visitSince(row: ProjectSeenRow | undefined, nowMs: number): SeenSince | null {
  if (!row) return null;
  if (nowMs - row.lookedAtMs < VISIT_GAP_MS) return row.before;
  return { lookedAtMs: row.lookedAtMs, seenToMs: row.seenToMs };
}
