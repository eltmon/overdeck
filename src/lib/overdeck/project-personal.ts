/**
 * PAN-7679, PAN-7684: what the operator prefers and uses, per project, in
 * `overdeck.db`: the star, the time of the last use and the sleep
 * (`project_personal`), the tags (`project_tags`), and the filters saved on the
 * page Projects (`project_filters`).
 *
 * This is the only module that reads or writes these tables. A row is keyed by
 * the project's registry key, so a display rename keeps it, and `pan project
 * rename-key` moves it (`project-key-rename.ts`). A removed project keeps its
 * rows, so its star returns when the project is added again. There is no person
 * column: only the operator's own sessions reach the routes that write here.
 *
 * The tables are created here, idempotently, the first time each database handle
 * is used (the `agent-question-records.ts` pattern).
 */
import { randomUUID } from 'node:crypto';

import {
  MAX_PROJECT_TAG_LENGTH, MAX_SAVED_FILTERS, type ProjectChange, type ProjectFilterCondition, type SavedProjectFilter,
} from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase, runSchemaTopUp } from './infra.js';

export interface ProjectPersonalRow {
  key: string;
  starredAtMs: number | null;
  lastUsedAtMs: number | null;
  /** Since when a person has it asleep; null: awake. */
  asleepAtMs: number | null;
}

/** A project in steady use is written at most once in this time. */
const USE_WRITE_INTERVAL_MS = 60_000;

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `project_personal` (`project_key` text PRIMARY KEY NOT NULL, `starred_at` integer, `last_used_at` integer, `asleep_at` integer)',
  'CREATE TABLE IF NOT EXISTS `project_tags` (`project_key` text NOT NULL, `tag` text NOT NULL COLLATE NOCASE, PRIMARY KEY (`project_key`, `tag`))',
  'CREATE TABLE IF NOT EXISTS `project_filters` (`id` text PRIMARY KEY NOT NULL, `name` text NOT NULL, `condition` text, `tags` text NOT NULL, `text` text NOT NULL, `created_at` integer NOT NULL)',
];

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    for (const ddl of CREATE_TABLES) db.exec(ddl);
    // A table from before PAN-7684. Another process can add the column first, which the top-up allows.
    const columns = db.prepare('PRAGMA table_info(`project_personal`)').all<{ name: string }>();
    if (!columns.some((column) => column.name === 'asleep_at')) {
      runSchemaTopUp(db, 'ALTER TABLE `project_personal` ADD COLUMN `asleep_at` integer');
    }
    tableReady.add(db);
  }
  return db;
}

export function listProjectPersonal(): ProjectPersonalRow[] {
  return database()
    .prepare('SELECT project_key AS key, starred_at AS starredAtMs, last_used_at AS lastUsedAtMs, asleep_at AS asleepAtMs FROM project_personal ORDER BY project_key')
    .all<{ key: string; starredAtMs: number | null; lastUsedAtMs: number | null; asleepAtMs: number | null }>()
    .map(({ key, starredAtMs, lastUsedAtMs, asleepAtMs }) => ({ key, starredAtMs, lastUsedAtMs, asleepAtMs }));
}

/** The tags of each project that has one, in alphabetical order. */
export function listProjectTags(): Map<string, string[]> {
  const tags = new Map<string, string[]>();
  for (const { key, tag } of database()
    .prepare('SELECT project_key AS key, tag FROM project_tags ORDER BY project_key, tag')
    .all<{ key: string; tag: string }>()) {
    tags.set(key, [...tags.get(key) ?? [], tag]);
  }
  return tags;
}

/** The tag as it is stored, or null when it cannot be one. */
export function projectTagOf(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const tag = value.trim();
  return tag.length >= 1 && tag.length <= MAX_PROJECT_TAG_LENGTH && !tag.includes(',') ? tag : null;
}

/** Changes one project; true when that changed anything. */
function changer(db: SqliteDatabase, change: ProjectChange, nowMs: number): (key: string) => boolean {
  if (change.kind === 'tag' || change.kind === 'untag') {
    const tag = projectTagOf(change.tag);
    if (tag === null) throw new Error('Not a tag');
    if (change.kind === 'untag') {
      const remove = db.prepare('DELETE FROM project_tags WHERE project_key = ? AND tag = ?');
      return (key) => remove.run(key, tag).changes > 0;
    }
    // One spelling in all projects: the one that is there already.
    const known = db.prepare('SELECT tag FROM project_tags WHERE tag = ? LIMIT 1').get<{ tag: string }>(tag)?.tag ?? tag;
    const add = db.prepare('INSERT OR IGNORE INTO project_tags (project_key, tag) VALUES (?, ?)');
    return (key) => add.run(key, known).changes > 0;
  }
  const column = change.kind === 'star' || change.kind === 'unstar' ? 'starred_at' : 'asleep_at';
  if (change.kind === 'unstar' || change.kind === 'wake') {
    const clear = db.prepare(`UPDATE project_personal SET ${column} = NULL WHERE project_key = ? AND ${column} IS NOT NULL`);
    return (key) => clear.run(key).changes > 0;
  }
  // A second star or sleep keeps the time of the first.
  const set = db.prepare(`
    INSERT INTO project_personal (project_key, ${column}) VALUES (?, ?)
    ON CONFLICT (project_key) DO UPDATE SET ${column} = excluded.${column} WHERE ${column} IS NULL
  `);
  return (key) => set.run(key, nowMs).changes > 0;
}

const starListeners = new Set<(keys: readonly string[]) => void>();

/** PAN-8099: `listener` hears of new stars in this process, after they are stored. Returns its end. */
export function onProjectsStarred(listener: (keys: readonly string[]) => void): () => void {
  starListeners.add(listener);
  return () => { starListeners.delete(listener); };
}

function tellStarred(keys: readonly string[]): void {
  if (keys.length > 0) for (const listener of starListeners) listener(keys);
}

/** Makes one change to several projects, all or none. Returns the keys that it changed, so that an Undo touches only those. */
export function changeProjects(keys: readonly string[], change: ProjectChange, nowMs: number): string[] {
  const db = database();
  const changed = db.transaction(() => {
    const changeOne = changer(db, change, nowMs);
    return [...new Set(keys)].filter(changeOne);
  })();
  if (change.kind === 'star') tellStarred(changed);
  return changed;
}

interface FilterRow {
  id: string;
  name: string;
  condition: ProjectFilterCondition | null;
  tags: string;
  text: string;
}

/** The saved filters, oldest first. */
export function listProjectFilters(): SavedProjectFilter[] {
  return database()
    .prepare('SELECT id, name, condition, tags, text FROM project_filters ORDER BY created_at, id')
    .all<FilterRow & Record<string, unknown>>()
    .map(({ id, name, condition, tags, text }) => ({ id, name, condition, tags: JSON.parse(tags) as string[], text }));
}

/** Saves a filter; one with the same name is replaced. False when there are already as many as fit. */
export function saveProjectFilter(filter: Omit<SavedProjectFilter, 'id'>, nowMs: number): boolean {
  const db = database();
  return db.transaction(() => {
    const values = [filter.name, filter.condition, JSON.stringify(filter.tags), filter.text];
    const same = db.prepare('SELECT id FROM project_filters WHERE name = ? COLLATE NOCASE').get<{ id: string }>(filter.name);
    if (same) {
      db.prepare('UPDATE project_filters SET name = ?, condition = ?, tags = ?, text = ? WHERE id = ?').run(...values, same.id);
      return true;
    }
    const count = db.prepare('SELECT COUNT(*) AS n FROM project_filters').get<{ n: number }>()?.n ?? 0;
    if (count >= MAX_SAVED_FILTERS) return false;
    db.prepare('INSERT INTO project_filters (name, condition, tags, text, id, created_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(...values, randomUUID(), nowMs);
    return true;
  })();
}

export function removeProjectFilter(id: string): void {
  database().prepare('DELETE FROM project_filters WHERE id = ?').run(id);
}

/** Starring a starred project keeps the time of its first star. */
export function setProjectStar(key: string, starred: boolean, nowMs: number): void {
  if (starred) {
    const { changes } = database().prepare(`
      INSERT INTO project_personal (project_key, starred_at) VALUES (?, ?)
      ON CONFLICT (project_key) DO UPDATE SET starred_at = excluded.starred_at WHERE starred_at IS NULL
    `).run(key, nowMs);
    if (changes > 0) tellStarred([key]);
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
