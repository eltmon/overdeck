/**
 * PAN-7686: the operator's stars of repositories on GitHub that are no project here, in `overdeck.db`
 * (`github_repository_stars`). A repository that is a project has the star of the project (`project-personal.ts`).
 *
 * A row holds GitHub's node id and the owner's login, and never the repository's name: a star tells nothing after the
 * access is gone. A row that GitHub no longer answers stays, because a lapsed single sign-on comes back. These are
 * Overdeck's own stars, not the ones on github.com.
 *
 * This is the only module that reads or writes the table. It is created here, the first time each database handle is
 * used, as in `project-personal.ts`.
 */
import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from './infra.js';

export interface RepositoryStar {
  id: string;
  /** Lower case. */
  owner: string;
  starredAtMs: number;
}

const CREATE_TABLE =
  'CREATE TABLE IF NOT EXISTS `github_repository_stars` (`repository_id` text PRIMARY KEY NOT NULL, `owner` text NOT NULL, `starred_at` integer NOT NULL)';

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLE);
    tableReady.add(db);
  }
  return db;
}

/** The newest first. */
export function listRepositoryStars(): RepositoryStar[] {
  return database()
    .prepare('SELECT repository_id AS id, owner, starred_at AS starredAtMs FROM github_repository_stars ORDER BY starred_at DESC, repository_id')
    .all<RepositoryStar>()
    .map(({ id, owner, starredAtMs }) => ({ id, owner, starredAtMs }));
}

/** Starring a starred repository keeps the time of its first star. */
export function setRepositoryStar({ id, owner, starred }: { id: string; owner: string; starred: boolean }, nowMs: number): void {
  if (starred) {
    database().prepare('INSERT INTO github_repository_stars (repository_id, owner, starred_at) VALUES (?, ?, ?) ON CONFLICT (repository_id) DO NOTHING')
      .run(id, owner.toLowerCase(), nowMs);
  } else {
    database().prepare('DELETE FROM github_repository_stars WHERE repository_id = ?').run(id);
  }
}
