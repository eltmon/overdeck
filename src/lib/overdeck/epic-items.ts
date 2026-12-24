/**
 * Door for epic items (PAN-7138): what the operator says about an epic that no
 * tracker and no forge knows. The only module that reads or writes `epic_items`.
 *
 * - `kept`: the epic is in the list of kept epics. Subject: the epic.
 * - `pull-request`: a loose pull request belongs to the epic. Subject: its ref.
 * - `wait`: the subject waits for the target, both refs, until it is merged or deployed.
 * - `optional`: the ticket is not needed. `replaced`: the target ticket replaces it.
 * - `confirmed`, `not-this-ticket`: the operator's answer about one ticket
 *   (subject) and one found pull request (target).
 *
 * An answer belongs to the ticket and the pull request, not to the epic: there
 * is one per pair, and its `epic_key` is the epic in which it was given last.
 * Keys and refs are stored in the forms of `epicTicketSubject` and
 * `pullRequestRefOf`; the callers pass those.
 *
 * A wait is a note and never stops a merge: no merge, review, pipeline or
 * Flywheel code may import this module.
 */
import { isDeepStrictEqual } from 'node:util';
import type { EpicItem, EpicItemKind, EpicWaitUntil, PullRequestSnapshot } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from './infra.js';

/** `pull-request` and `wait` rows of one epic. */
export const MAX_FOLLOWED_ROWS_PER_EPIC = 50;

/** `stale`: the last read failed, and this is the state before it. */
export type StoredSnapshot = PullRequestSnapshot & { stale?: true };

export interface StoredEpicItem extends EpicItem {
  /** The followed pull request, or for an answer the one it is about. */
  snapshot: StoredSnapshot | null;
  mergeCommit: string | null;
}

export interface FollowedRead {
  snapshot: StoredSnapshot;
  mergeCommit: string | null;
}

export interface NewEpicItem {
  epicKey: string;
  kind: Exclude<EpicItemKind, 'confirmed' | 'not-this-ticket'>;
  subject: string;
  target?: string;
  until?: EpicWaitUntil;
  read?: FollowedRead;
}

export interface NewAnswer {
  ticket: string;
  ref: string;
  confirmed: boolean;
  snapshot: PullRequestSnapshot | null;
}

export type AddEpicItemResult =
  | { ok: true; item: StoredEpicItem; created: boolean }
  | { ok: false; reason: 'limit' }
  /** `path` starts and ends with the subject. */
  | { ok: false; reason: 'loop'; path: string[] };

interface ItemRow {
  id: number;
  epic_key: string;
  kind: EpicItemKind;
  subject: string;
  target: string;
  until: EpicWaitUntil | null;
  confirmed_at: number | null;
  merge_commit: string | null;
  snapshot_json: string | null;
  created_at: number;
}

const ANSWER_KINDS = `('confirmed', 'not-this-ticket')`;
/** The rows that follow the pull request bound to both parameters. */
const FOLLOWS = `((kind = 'pull-request' AND subject = ?) OR (kind = 'wait' AND target = ?))`;

/** Damaged text reads as "no snapshot"; the next sweep fills it again. */
function parseSnapshot(json: string | null): StoredSnapshot | null {
  if (!json) return null;
  try {
    const value = JSON.parse(json) as StoredSnapshot | null;
    return value && ['open', 'merged', 'closed'].includes(value.state) ? value : null;
  } catch {
    return null;
  }
}

const iso = (at: number | null) => (at === null ? null : new Date(at).toISOString());

function toItem(row: ItemRow): StoredEpicItem {
  return {
    id: row.id,
    epicKey: row.epic_key,
    kind: row.kind,
    subject: row.subject,
    target: row.target || null,
    until: row.until,
    confirmedAt: iso(row.confirmed_at),
    createdAt: iso(row.created_at)!,
    snapshot: parseSnapshot(row.snapshot_json),
    mergeCommit: row.merge_commit,
  };
}

const rowById = (db: SqliteDatabase, id: number) => db.prepare('SELECT * FROM epic_items WHERE id = ?').get<ItemRow>(id);
const itemById = (db: SqliteDatabase, id: number) => toItem(rowById(db, id)!);

/** Every row of an epic except answers, oldest first. */
export function listEpicItems(epicKey: string): StoredEpicItem[] {
  return getOverdeckDatabase()
    .prepare(`SELECT * FROM epic_items WHERE epic_key = ? AND kind NOT IN ${ANSWER_KINDS} ORDER BY id`)
    .all<ItemRow>(epicKey)
    .map(toItem);
}

/** The answers for these tickets, whichever epic they were given in. */
export function listAnswers(ticketKeys: readonly string[]): StoredEpicItem[] {
  if (ticketKeys.length === 0) return [];
  return getOverdeckDatabase()
    .prepare(`SELECT * FROM epic_items WHERE kind IN ${ANSWER_KINDS} AND subject IN (SELECT value FROM json_each(?)) ORDER BY id`)
    .all<ItemRow>(JSON.stringify(ticketKeys))
    .map(toItem);
}

/** The `kept` rows, newest first. */
export function listKeptEpics(): StoredEpicItem[] {
  return getOverdeckDatabase()
    .prepare(`SELECT * FROM epic_items WHERE kind = 'kept' ORDER BY created_at DESC, id DESC`)
    .all<ItemRow>()
    .map(toItem);
}

/** One row of an epic. An answer is found through any epic, because every epic with its ticket shows it. */
export function getEpicItem(epicKey: string, id: number): StoredEpicItem | null {
  const row = getOverdeckDatabase()
    .prepare(`SELECT * FROM epic_items WHERE id = ? AND (epic_key = ? OR kind IN ${ANSWER_KINDS})`)
    .get<ItemRow>(id, epicKey);
  return row ? toItem(row) : null;
}

function sameRow(db: SqliteDatabase, input: NewEpicItem): ItemRow | undefined {
  return db.prepare('SELECT * FROM epic_items WHERE epic_key = ? AND kind = ? AND subject = ? AND target = ?')
    .get<ItemRow>(input.epicKey, input.kind, input.subject, input.target ?? '');
}

const isFollowing = (kind: EpicItemKind) => kind === 'pull-request' || kind === 'wait';

/** From the new target along the epic's rows of the same kind: the way back to the subject, or null. */
function loopPath(db: SqliteDatabase, { epicKey, kind, subject, target }: NewEpicItem): string[] | null {
  if ((kind !== 'wait' && kind !== 'replaced') || !target) return null;
  const targets = db.prepare('SELECT target FROM epic_items WHERE epic_key = ? AND kind = ? AND subject = ? ORDER BY id');
  const seen = new Set([target]);
  const paths = [[subject, target]];
  for (const path of paths) {
    const last = path.at(-1)!;
    if (last === subject) return path;
    for (const next of targets.all<{ target: string }>(epicKey, kind, last)) {
      if (seen.has(next.target)) continue;
      seen.add(next.target);
      paths.push([...path, next.target]);
    }
  }
  return null;
}

function refusal(db: SqliteDatabase, input: NewEpicItem): Extract<AddEpicItemResult, { ok: false }> | null {
  if (isFollowing(input.kind)) {
    const { n } = db.prepare(`SELECT COUNT(*) AS n FROM epic_items WHERE epic_key = ? AND kind IN ('pull-request', 'wait')`)
      .get<{ n: number }>(input.epicKey)!;
    if (n >= MAX_FOLLOWED_ROWS_PER_EPIC) return { ok: false, reason: 'limit' };
  }
  const path = loopPath(db, input);
  return path ? { ok: false, reason: 'loop', path } : null;
}

const hasRows = (db: SqliteDatabase, epicKey: string) =>
  db.prepare('SELECT 1 AS found FROM epic_items WHERE epic_key = ? LIMIT 1').get(epicKey) !== undefined;

/** The first row of an epic keeps it. Later ones do not, so a removed `kept` stays removed while the epic has rows. */
function keepEpic(db: SqliteDatabase, epicKey: string, now: number): void {
  db.prepare(`INSERT INTO epic_items (epic_key, kind, subject, created_at) VALUES (?, 'kept', ?, ?) ON CONFLICT DO NOTHING`)
    .run(epicKey, epicKey, now);
}

/** The checks of `addEpicItem` without a write: the existing row, a refusal, or null when it can be added. */
export function checkEpicItem(input: NewEpicItem): AddEpicItemResult | null {
  const db = getOverdeckDatabase();
  return db.transaction((): AddEpicItemResult | null => {
    const existing = sameRow(db, input);
    return existing ? { ok: true, item: toItem(existing), created: false } : refusal(db, input);
  }, 'deferred')();
}

/** Adds a row. The same row again answers the first one; only a wait's `until` can change it. */
export function addEpicItem(input: NewEpicItem, now: number = Date.now()): AddEpicItemResult {
  const { epicKey, kind, subject, target = '', until = null, read } = input;
  const db = getOverdeckDatabase();
  return db.transaction((): AddEpicItemResult => {
    const existing = sameRow(db, input);
    if (existing) {
      if (kind === 'wait' && until !== existing.until) {
        db.prepare('UPDATE epic_items SET until = ?, confirmed_at = NULL WHERE id = ?').run(until, existing.id);
      }
      return { ok: true, item: itemById(db, existing.id), created: false };
    }
    const refused = refusal(db, input);
    if (refused) return refused;

    const first = !hasRows(db, epicKey);
    // One replacement per ticket: a new one takes the old one's place.
    if (kind === 'replaced') db.prepare(`DELETE FROM epic_items WHERE epic_key = ? AND kind = 'replaced' AND subject = ?`).run(epicKey, subject);
    const { lastInsertRowid } = db
      .prepare('INSERT INTO epic_items (epic_key, kind, subject, target, until, merge_commit, snapshot_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(epicKey, kind, subject, target, until, read?.mergeCommit ?? null, read ? JSON.stringify(read.snapshot) : null, now);
    if (first) keepEpic(db, epicKey, now);
    return { ok: true, item: itemById(db, Number(lastInsertRowid)), created: true };
  })();
}

/** Stores all answers or none, in the order given. The same answer again keeps its row and id. */
export function writeAnswers(epicKey: string, answers: readonly NewAnswer[], now: number = Date.now()): StoredEpicItem[] {
  if (answers.length === 0) return [];
  const db = getOverdeckDatabase();
  return db.transaction((): StoredEpicItem[] => {
    const first = !hasRows(db, epicKey);
    const present = db.prepare(`SELECT * FROM epic_items WHERE kind IN ${ANSWER_KINDS} AND subject = ? AND target = ? ORDER BY id`);
    const remove = db.prepare('DELETE FROM epic_items WHERE id = ?');
    const move = db.prepare('UPDATE epic_items SET epic_key = ?, snapshot_json = COALESCE(?, snapshot_json) WHERE id = ?');
    const insert = db.prepare('INSERT INTO epic_items (epic_key, kind, subject, target, snapshot_json, created_at) VALUES (?, ?, ?, ?, ?, ?)');
    const items = answers.map(({ ticket, ref, confirmed, snapshot }) => {
      const kind = confirmed ? 'confirmed' : 'not-this-ticket';
      const json = snapshot ? JSON.stringify(snapshot) : null;
      const rows = present.all<ItemRow>(ticket, ref);
      const same = rows.find((row) => row.kind === kind);
      for (const row of rows) if (row !== same) remove.run(row.id);
      if (same) move.run(epicKey, json, same.id);
      return itemById(db, same?.id ?? Number(insert.run(epicKey, kind, ticket, ref, json, now).lastInsertRowid));
    });
    if (first) keepEpic(db, epicKey, now);
    return items;
  })();
}

/**
 * "It's deployed" is about the pull request: it sets, or with null clears, every
 * wait of the epic for the same deploy. A time already set stays. Null when the
 * row is no wait for a deploy in this epic.
 */
export function setDeployConfirmed(epicKey: string, id: number, at: number | null): StoredEpicItem | null {
  const db = getOverdeckDatabase();
  return db.transaction((): StoredEpicItem | null => {
    const row = rowById(db, id);
    if (!row || row.epic_key !== epicKey || row.kind !== 'wait' || row.until !== 'deployed') return null;
    db.prepare(`
      UPDATE epic_items SET confirmed_at = ${at === null ? '?' : 'COALESCE(confirmed_at, ?)'}
      WHERE epic_key = ? AND kind = 'wait' AND target = ? AND until = 'deployed'
    `).run(at, epicKey, row.target);
    return itemById(db, id);
  })();
}

/** Removes one row and answers it. Removing `kept` leaves the epic's other rows. */
export function removeEpicItem(epicKey: string, id: number): StoredEpicItem | null {
  const db = getOverdeckDatabase();
  return db.transaction((): StoredEpicItem | null => {
    const item = getEpicItem(epicKey, id);
    if (item) db.prepare('DELETE FROM epic_items WHERE id = ?').run(id);
    return item;
  })();
}

const SETTLED_ORDER = { open: 1, closed: 2, merged: 3 } as const;
const settledRank = (snapshot: StoredSnapshot | null) => (snapshot ? SETTLED_ORDER[snapshot.state] : 0);

/**
 * Distinct followed pull requests, with the epics that name each. When rows
 * differ, the snapshot is the least settled one: a row added after the merge
 * must not stop the read that an older row still needs.
 */
export function listFollowedPullRequests(): Array<{ ref: string; snapshot: StoredSnapshot | null; epicKeys: string[] }> {
  const rows = getOverdeckDatabase()
    .prepare(`
      SELECT CASE kind WHEN 'wait' THEN target ELSE subject END AS ref, epic_key, snapshot_json
      FROM epic_items WHERE kind IN ('pull-request', 'wait') ORDER BY id
    `)
    .all<{ ref: string; epic_key: string; snapshot_json: string | null }>();
  const followed = new Map<string, { ref: string; snapshot: StoredSnapshot | null; epicKeys: string[] }>();
  for (const { ref, epic_key: epicKey, snapshot_json: json } of rows) {
    const snapshot = parseSnapshot(json);
    const entry = followed.get(ref);
    if (!entry) {
      followed.set(ref, { ref, snapshot, epicKeys: [epicKey] });
      continue;
    }
    if (!entry.epicKeys.includes(epicKey)) entry.epicKeys.push(epicKey);
    if (settledRank(snapshot) < settledRank(entry.snapshot)) entry.snapshot = snapshot;
  }
  return [...followed.values()];
}

const withoutSyncTime = (snapshot: StoredSnapshot | null) => snapshot && { ...snapshot, syncedAt: '' };

/** Every row that follows this PR. Writes only what changed, ignoring `syncedAt`; a merge commit is never cleared. */
export function storeFollowedRead(ref: string, read: FollowedRead): number {
  const db = getOverdeckDatabase();
  return db.transaction((): number => {
    const update = db.prepare('UPDATE epic_items SET snapshot_json = ?, merge_commit = COALESCE(?, merge_commit) WHERE id = ?');
    let changed = 0;
    for (const row of db.prepare(`SELECT * FROM epic_items WHERE ${FOLLOWS}`).all<ItemRow>(ref, ref)) {
      const sameSnapshot = isDeepStrictEqual(withoutSyncTime(parseSnapshot(row.snapshot_json)), withoutSyncTime(read.snapshot));
      if (sameSnapshot && (read.mergeCommit === null || read.mergeCommit === row.merge_commit)) continue;
      update.run(JSON.stringify(read.snapshot), read.mergeCommit, row.id);
      changed += 1;
    }
    return changed;
  })();
}

/** A read of this PR failed: its rows keep their last state, marked stale. */
export function markFollowedStale(ref: string): number {
  const db = getOverdeckDatabase();
  return db.transaction((): number => {
    const update = db.prepare('UPDATE epic_items SET snapshot_json = ? WHERE id = ?');
    let changed = 0;
    for (const row of db.prepare(`SELECT * FROM epic_items WHERE ${FOLLOWS}`).all<ItemRow>(ref, ref)) {
      const snapshot = parseSnapshot(row.snapshot_json);
      if (!snapshot || snapshot.stale) continue;
      update.run(JSON.stringify({ ...snapshot, stale: true }), row.id);
      changed += 1;
    }
    return changed;
  })();
}
