/**
 * PAN-8198: rooms of bots and people, in `overdeck.db` (`managed_bot_rooms`, `managed_bot_room_members`, `managed_bot_room_posts`,
 * `managed_bot_room_runs`). This is the only module that writes them, but for deleted posts (`managed-bot-delete-records.ts`).
 * See docs/managed-bots/rooms.md.
 *
 * - The computer where the operator made a room keeps it. Nothing of it is stored on another one.
 * - A member has an id for the time it is in. Whoever is taken out and comes back has another one, so what was meant for the
 *   first time does not reach them.
 * - A post names the members it is for when it is written. One with a time waits as `scheduled`. `seq` is the order in which posts
 *   were posted, so it gets a new one when it goes out.
 * - A run is one bot that one post asks. It only holds the id of the request (`managed-bot-handoff-records.ts`), which knows how it
 *   stands and has the answer, or the code why there is none.
 */
import type { ManagedBotHandoffKind, ManagedBotInvitedRole, ManagedBotPrincipal, ManagedBotPrincipalKind } from '@overdeck/contracts';
import { managedBotRoomHandle } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { managedBotAuthorityDatabase } from './managed-bot-authority-records.js';
import { claimManagedBotChatFiles } from './managed-bot-chat-records.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

type Who = Pick<ManagedBotPrincipal, 'kind' | 'id'>;

export interface ManagedBotRoomRecord {
  readonly id: string;
  readonly name: string;
  readonly projectKey: string | null;
  readonly revision: number;
  readonly closedAtMs: number | null;
}

export interface ManagedBotRoomMemberRecord {
  readonly id: string;
  readonly roomId: string;
  /** `<computer>/<bot>`, or null for a person. */
  readonly ref: string | null;
  readonly principal: ManagedBotPrincipal | null;
  /** Null for a bot and for the operator. */
  readonly role: ManagedBotInvitedRole | null;
  readonly name: string;
  readonly handle: string;
  readonly address: string;
  readonly computer: string;
  /** They read posts after this one. */
  readonly afterSeq: number;
  readonly removedAtMs: number | null;
}
export type NewManagedBotRoomMember = Pick<ManagedBotRoomMemberRecord, 'id' | 'ref' | 'principal' | 'role' | 'name' | 'handle' | 'computer'>;

/** `deleted`: only the row is left. Its code is `not-posted` when it never went out, and then nobody sees it. */
export type ManagedBotRoomPostState = 'posted' | 'scheduled' | 'cancelled' | 'deleted';

export interface ManagedBotRoomPostRecord {
  readonly id: string;
  readonly seq: number;
  readonly roomId: string;
  /** The post it answers. */
  readonly parentId: string | null;
  readonly author: ManagedBotPrincipal;
  readonly text: string;
  readonly files: readonly string[];
  readonly kind: ManagedBotHandoffKind;
  readonly isDirect: boolean;
  /** Ids of members: everybody it names, and for a direct answer also those who read what it answers. */
  readonly to: readonly string[];
  readonly state: ManagedBotRoomPostState;
  readonly code: string | null;
  readonly dueAtMs: number;
}
export type NewManagedBotRoomPost = Omit<ManagedBotRoomPostRecord, 'seq' | 'code'>;

export interface ManagedBotRoomRunRecord {
  readonly id: string;
  readonly postId: string;
  readonly memberId: string;
  /** Null: nobody was asked yet, or nobody will be, and then `code` says why. */
  readonly handoffId: string | null;
  readonly code: string | null;
  readonly isStopped: boolean;
  readonly updatedAtMs: number;
}

export type ManagedBotRoomChange =
  | { readonly action: 'add'; readonly member: NewManagedBotRoomMember }
  | { readonly action: 'remove'; readonly memberId: string }
  | { readonly action: 'role'; readonly memberId: string; readonly role: ManagedBotInvitedRole }
  | { readonly action: 'close' };

export type ManagedBotRoomOutcome =
  | { readonly kind: 'changed'; readonly room: ManagedBotRoomRecord; readonly replayed: boolean }
  | { readonly kind: 'unknown' | 'operation-reused' | 'closed' | 'unknown-member' | 'already-in' }
  | { readonly kind: 'stale'; readonly revision: number };

export type ManagedBotRoomPostOutcome =
  | { readonly kind: 'kept'; readonly post: ManagedBotRoomPostRecord; readonly replayed: boolean }
  | { readonly kind: 'operation-reused' | 'unknown-file' };

interface RoomRow { id: string; name: string; project_key: string | null; revision: number; closed_at: number | null; operation_id: string; fingerprint: string }
interface MemberRow {
  id: string; room_id: string; ref: string | null; principal_kind: ManagedBotPrincipalKind | null; principal_id: string | null; label: string | null; role: ManagedBotInvitedRole | null;
  name: string; handle: string; address: string; computer: string; after_seq: number; removed_at: number | null;
}
interface PostRow {
  seq: number; id: string; room_id: string; parent_id: string | null; author_kind: ManagedBotPrincipalKind; author_id: string; author_label: string; text: string; files: string;
  kind: ManagedBotHandoffKind; direct: number; recipients: string; state: ManagedBotRoomPostState; code: string | null; due_at: number; fingerprint: string;
}
interface RunRow { id: string; post_id: string; member_id: string; handoff_id: string | null; code: string | null; stopped: number; updated_at: number }

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_rooms` (`id` text PRIMARY KEY NOT NULL, `name` text NOT NULL, `project_key` text, `revision` integer NOT NULL, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, `created_at` integer NOT NULL, `closed_at` integer)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_room_members` (`id` text PRIMARY KEY NOT NULL, `room_id` text NOT NULL, `ref` text, `principal_kind` text, `principal_id` text, `label` text, `role` text, `name` text NOT NULL, `handle` text NOT NULL, `address` text NOT NULL, `computer` text NOT NULL, `after_seq` integer NOT NULL, `joined_at` integer NOT NULL, `removed_at` integer)',
  'CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_room_members_address` ON `managed_bot_room_members` (`room_id`, `address`) WHERE `removed_at` IS NULL',
  'CREATE TABLE IF NOT EXISTS `managed_bot_room_posts` (`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `id` text NOT NULL UNIQUE, `room_id` text NOT NULL, `parent_id` text, `author_kind` text NOT NULL, `author_id` text NOT NULL, `author_label` text NOT NULL, `text` text NOT NULL, `files` text NOT NULL, `kind` text NOT NULL, `direct` integer NOT NULL, `recipients` text NOT NULL, `state` text NOT NULL, `code` text, `due_at` integer NOT NULL, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, UNIQUE (`room_id`, `author_kind`, `author_id`, `operation_id`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_room_posts_room` ON `managed_bot_room_posts` (`room_id`, `seq`)',
  "CREATE INDEX IF NOT EXISTS `managed_bot_room_posts_due` ON `managed_bot_room_posts` (`due_at`) WHERE `state` = 'scheduled'",
  'CREATE TABLE IF NOT EXISTS `managed_bot_room_runs` (`id` text PRIMARY KEY NOT NULL, `post_id` text NOT NULL, `member_id` text NOT NULL, `handoff_id` text, `code` text, `stopped` integer NOT NULL DEFAULT 0, `updated_at` integer NOT NULL, UNIQUE (`post_id`, `member_id`))',
  'CREATE INDEX IF NOT EXISTS `managed_bot_room_runs_handoff` ON `managed_bot_room_runs` (`handoff_id`)',
  'CREATE INDEX IF NOT EXISTS `managed_bot_room_runs_waiting` ON `managed_bot_room_runs` (`post_id`) WHERE `handoff_id` IS NULL AND `code` IS NULL',
].join(';\n');

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = managedBotAuthorityDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLES);
    tableReady.add(db);
  }
  return db;
}

const roomFromRow = (row: RoomRow): ManagedBotRoomRecord => ({ id: row.id, name: row.name, projectKey: row.project_key, revision: row.revision, closedAtMs: row.closed_at });
const memberFromRow = (row: MemberRow): ManagedBotRoomMemberRecord => ({
  id: row.id, roomId: row.room_id, ref: row.ref, principal: row.principal_kind === null ? null : { kind: row.principal_kind, id: row.principal_id!, label: row.label! }, role: row.role,
  name: row.name, handle: row.handle, address: row.address, computer: row.computer, afterSeq: row.after_seq, removedAtMs: row.removed_at,
});
const postFromRow = (row: PostRow): ManagedBotRoomPostRecord => ({
  id: row.id, seq: row.seq, roomId: row.room_id, parentId: row.parent_id, author: { kind: row.author_kind, id: row.author_id, label: row.author_label }, text: row.text,
  files: JSON.parse(row.files) as string[], kind: row.kind, isDirect: row.direct === 1, to: JSON.parse(row.recipients) as string[], state: row.state, code: row.code, dueAtMs: row.due_at,
});
const runFromRow = (row: RunRow): ManagedBotRoomRunRecord =>
  ({ id: row.id, postId: row.post_id, memberId: row.member_id, handoffId: row.handoff_id, code: row.code, isStopped: row.stopped === 1, updatedAtMs: row.updated_at });

const roomRow = (db: SqliteDatabase, id: string): RoomRow | undefined => db.prepare('SELECT * FROM managed_bot_rooms WHERE id = ?').get<RoomRow>(id);

/** False: it is in already. */
function insertMember(db: SqliteDatabase, roomId: string, member: NewManagedBotRoomMember, nowMs: number): boolean {
  const { principal, ref } = member;
  const live = listManagedBotRoomMembers(roomId).filter(({ removedAtMs }) => removedAtMs === null);
  if (live.some((other) => (ref === null ? other.principal?.kind === principal!.kind && other.principal.id === principal!.id : other.ref === ref))) return false;
  // Two computers can have one name, and then the second one gets a number.
  const address = `${member.handle}/${managedBotRoomHandle(member.computer) || 'computer'}`;
  let free = address;
  for (let number = 2; live.some((other) => other.address === free); number++) free = `${address}-${number}`;
  const last = db.prepare('SELECT MAX(seq) AS seq FROM managed_bot_room_posts WHERE room_id = ?').get<{ seq: number | null }>(roomId)?.seq ?? 0;
  db.prepare(`
    INSERT INTO managed_bot_room_members (id, room_id, ref, principal_kind, principal_id, label, role, name, handle, address, computer, after_seq, joined_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(member.id, roomId, ref, principal?.kind ?? null, principal?.id ?? null, principal?.label ?? null, member.role, member.name, member.handle, free, member.computer, last, nowMs);
  return true;
}

/** Makes a room with everybody who is in it from the start. The same operation again gives the same room. */
export function insertManagedBotRoom(
  room: Pick<ManagedBotRoomRecord, 'id' | 'name' | 'projectKey'>, members: readonly NewManagedBotRoomMember[], operation: ManagedBotOperation, nowMs: number,
): ManagedBotRoomOutcome {
  const db = database();
  return db.transaction((): ManagedBotRoomOutcome => {
    const earlier = db.prepare('SELECT * FROM managed_bot_rooms WHERE operation_id = ?').get<RoomRow>(operation.id);
    if (earlier) return earlier.fingerprint === operation.fingerprint ? { kind: 'changed', room: roomFromRow(earlier), replayed: true } : { kind: 'operation-reused' };
    db.prepare('INSERT INTO managed_bot_rooms (id, name, project_key, revision, operation_id, fingerprint, created_at) VALUES (?, ?, ?, 1, ?, ?, ?)').run(room.id, room.name, room.projectKey, operation.id, operation.fingerprint, nowMs);
    for (const member of members) insertMember(db, room.id, member, nowMs);
    return { kind: 'changed', room: roomFromRow(roomRow(db, room.id)!), replayed: false };
  })();
}

export function getManagedBotRoom(id: string): ManagedBotRoomRecord | null {
  const row = roomRow(database(), id);
  return row ? roomFromRow(row) : null;
}

/** Newest first. `of`: only those this person is in. */
export function listManagedBotRooms(of: Who | null): ManagedBotRoomRecord[] {
  const db = database();
  const rows = of === null
    ? db.prepare('SELECT * FROM managed_bot_rooms ORDER BY created_at DESC, rowid DESC').all<RoomRow>()
    : db.prepare('SELECT * FROM managed_bot_rooms WHERE id IN (SELECT room_id FROM managed_bot_room_members WHERE principal_kind = ? AND principal_id = ? AND removed_at IS NULL) ORDER BY created_at DESC, rowid DESC').all<RoomRow>(of.kind, of.id);
  return rows.map(roomFromRow);
}

/** Also those who were taken out, because their posts stay. */
export const listManagedBotRoomMembers = (roomId: string): ManagedBotRoomMemberRecord[] =>
  database().prepare('SELECT * FROM managed_bot_room_members WHERE room_id = ? ORDER BY joined_at, rowid').all<MemberRow>(roomId).map(memberFromRow);

/** Changes who is in, when nobody changed it since `revision`. */
export function changeManagedBotRoom(roomId: string, revision: number, change: ManagedBotRoomChange, operation: ManagedBotOperation, nowMs: number): ManagedBotRoomOutcome {
  const db = database();
  return db.transaction((): ManagedBotRoomOutcome => {
    const row = roomRow(db, roomId);
    if (!row) return { kind: 'unknown' };
    if (row.operation_id === operation.id) return row.fingerprint === operation.fingerprint ? { kind: 'changed', room: roomFromRow(row), replayed: true } : { kind: 'operation-reused' };
    if (row.closed_at !== null) return { kind: 'closed' };
    if (row.revision !== revision) return { kind: 'stale', revision: row.revision };
    switch (change.action) {
      case 'add':
        if (!insertMember(db, roomId, change.member, nowMs)) return { kind: 'already-in' };
        break;
      // The operator has no role, and can neither go nor become less.
      case 'remove':
        if (db.prepare('UPDATE managed_bot_room_members SET removed_at = ? WHERE id = ? AND room_id = ? AND removed_at IS NULL AND (ref IS NOT NULL OR role IS NOT NULL)').run(nowMs, change.memberId, roomId).changes !== 1) return { kind: 'unknown-member' };
        break;
      case 'role':
        if (db.prepare('UPDATE managed_bot_room_members SET role = ? WHERE id = ? AND room_id = ? AND removed_at IS NULL AND role IS NOT NULL').run(change.role, change.memberId, roomId).changes !== 1) return { kind: 'unknown-member' };
        break;
      case 'close':
        db.prepare('UPDATE managed_bot_rooms SET closed_at = ? WHERE id = ?').run(nowMs, roomId);
        break;
    }
    db.prepare('UPDATE managed_bot_rooms SET revision = revision + 1, operation_id = ?, fingerprint = ? WHERE id = ?').run(operation.id, operation.fingerprint, roomId);
    return { kind: 'changed', room: roomFromRow(roomRow(db, roomId)!), replayed: false };
  })();
}

/** A linked computer is gone: its operator and its bots are out of every room. */
export function endManagedBotRoomMembersOf(hostId: string, nowMs: number): void {
  const db = database();
  db.transaction(() => {
    const rooms = db.prepare("UPDATE managed_bot_room_members SET removed_at = ? WHERE removed_at IS NULL AND ((principal_kind = 'machine' AND principal_id = ?) OR substr(ref, 1, ?) = ?) RETURNING room_id")
      .all<{ room_id: string }>(nowMs, hostId, hostId.length + 1, `${hostId}/`);
    for (const id of new Set(rooms.map(({ room_id }) => room_id))) db.prepare('UPDATE managed_bot_rooms SET revision = revision + 1 WHERE id = ?').run(id);
  })();
}

/** Keeps a post with a run for each bot it asks. The same operation again gives the same post. */
export function insertManagedBotRoomPost(post: NewManagedBotRoomPost, runs: readonly Pick<ManagedBotRoomRunRecord, 'id' | 'memberId'>[], operation: ManagedBotOperation, nowMs: number): ManagedBotRoomPostOutcome {
  const db = database();
  return db.transaction((): ManagedBotRoomPostOutcome => {
    const { author } = post;
    const earlier = db.prepare('SELECT * FROM managed_bot_room_posts WHERE room_id = ? AND author_kind = ? AND author_id = ? AND operation_id = ?').get<PostRow>(post.roomId, author.kind, author.id, operation.id);
    if (earlier) return earlier.fingerprint === operation.fingerprint ? { kind: 'kept', post: postFromRow(earlier), replayed: true } : { kind: 'operation-reused' };
    if (!claimManagedBotChatFiles(post.files, post.roomId, author, post.id)) return { kind: 'unknown-file' };
    db.prepare(`
      INSERT INTO managed_bot_room_posts (id, room_id, parent_id, author_kind, author_id, author_label, text, files, kind, direct, recipients, state, due_at, operation_id, fingerprint)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      post.id, post.roomId, post.parentId, author.kind, author.id, author.label, post.text, JSON.stringify(post.files), post.kind, post.isDirect ? 1 : 0, JSON.stringify(post.to), post.state, post.dueAtMs,
      operation.id, operation.fingerprint,
    );
    for (const run of runs) db.prepare('INSERT INTO managed_bot_room_runs (id, post_id, member_id, updated_at) VALUES (?, ?, ?, ?)').run(run.id, post.id, run.memberId, nowMs);
    return { kind: 'kept', post: getManagedBotRoomPost(post.id)!, replayed: false };
  })();
}

export function getManagedBotRoomPost(id: string): ManagedBotRoomPostRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_room_posts WHERE id = ?').get<PostRow>(id);
  return row ? postFromRow(row) : null;
}

/** All posts of a room, oldest first. */
export const listManagedBotRoomPosts = (roomId: string): ManagedBotRoomPostRecord[] =>
  database().prepare('SELECT * FROM managed_bot_room_posts WHERE room_id = ? ORDER BY seq').all<PostRow>(roomId).map(postFromRow);

export const listDueManagedBotRoomPosts = (nowMs: number): ManagedBotRoomPostRecord[] =>
  database().prepare("SELECT * FROM managed_bot_room_posts WHERE state = 'scheduled' AND due_at <= ? ORDER BY due_at, seq").all<PostRow>(nowMs).map(postFromRow);

/** Posts one whose time has come, as the newest of its room, or calls it off. Only a scheduled one changes. */
export function moveManagedBotRoomPost(id: string, to: { readonly state: 'posted' | 'cancelled'; readonly code: string | null }, nowMs: number): boolean {
  return database().prepare("UPDATE managed_bot_room_posts SET state = ?, code = ?, due_at = CASE WHEN ? = 'posted' THEN ? ELSE due_at END, seq = CASE WHEN ? = 'posted' THEN (SELECT MAX(seq) + 1 FROM managed_bot_room_posts) ELSE seq END WHERE id = ? AND state = 'scheduled'").run(to.state, to.code, to.state, nowMs, to.state, id).changes === 1;
}

/** The runs of one room. */
export const listManagedBotRoomRuns = (roomId: string): ManagedBotRoomRunRecord[] =>
  database().prepare('SELECT r.* FROM managed_bot_room_runs r JOIN managed_bot_room_posts p ON p.id = r.post_id WHERE p.room_id = ? ORDER BY r.rowid').all<RunRow>(roomId).map(runFromRow);

/** Those whose bot was not asked yet, of every room. */
export const listWaitingManagedBotRoomRuns = (): ManagedBotRoomRunRecord[] =>
  database().prepare("SELECT r.* FROM managed_bot_room_runs r JOIN managed_bot_room_posts p ON p.id = r.post_id WHERE r.handoff_id IS NULL AND r.code IS NULL AND p.state = 'posted' ORDER BY r.rowid").all<RunRow>().map(runFromRow);

export function getManagedBotRoomRun(of: { readonly id: string } | { readonly handoffId: string }): ManagedBotRoomRunRecord | null {
  const [column, value] = 'id' in of ? ['id', of.id] : ['handoff_id', of.handoffId];
  const row = database().prepare(`SELECT * FROM managed_bot_room_runs WHERE ${column} = ?`).get<RunRow>(value);
  return row ? runFromRow(row) : null;
}

/** The request of a run, or why there is none. It is set once. */
export function settleManagedBotRoomRun(id: string, { handoffId, code }: { readonly handoffId?: string; readonly code?: string }, nowMs: number): void {
  database().prepare('UPDATE managed_bot_room_runs SET handoff_id = ?, code = ?, updated_at = ? WHERE id = ? AND handoff_id IS NULL AND code IS NULL').run(handoffId ?? null, code ?? null, nowMs, id);
}

/** Somebody stopped it. It holds also for a request that is made at this moment. */
export function stopManagedBotRoomRun(id: string, nowMs: number): void {
  database().prepare('UPDATE managed_bot_room_runs SET stopped = 1, updated_at = ? WHERE id = ? AND stopped = 0').run(nowMs, id);
}
