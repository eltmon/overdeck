/**
 * PAN-8186: the managed bots of this Overdeck, in `overdeck.db` (`managed_bots`,
 * `managed_bot_projects`, `managed_bot_operations`).
 *
 * This is the only module that reads or writes the three tables (a project key rename also updates
 * `managed_bot_projects`, see `project-key-rename.ts`). The profile service
 * (`src/dashboard/server/services/managed-bots/identity-profiles.ts`) checks input and hosts first.
 *
 * Every change is one immediate transaction: it answers a repeated operation id with the saved bot
 * instead of writing again, compares the revision the caller edited from, writes, and records the operation. An
 * operation row keeps ids, the action and a hash of the request, never the request. No row is ever
 * deleted: an archived bot keeps its profile, its grants and its handle.
 *
 * The tables are created here, idempotently, the first time each database handle is used (the
 * `bot-task-records.ts` pattern).
 */
import type { ManagedBotAvatar, ManagedBotProfile, ManagedBotRuntime, ManagedBotStatus } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from './infra.js';

/** `items-off`, `items-on`: whether it may add new items (PAN-8190). */
export type ManagedBotAction = 'create' | 'edit' | 'pause' | 'resume' | 'archive' | 'restore' | 'items-off' | 'items-on';

/** One request, so that a retry of it is not done twice (NFR-2). */
export interface ManagedBotOperation {
  id: string;
  /** SHA-256 hex of the request: the same id with another request is refused. */
  fingerprint: string;
}

export interface NewManagedBot {
  id: string;
  ownerId: string;
  hostId: string;
  hostLabel: string;
  /** True when the host is this computer: only then does a local project key rename reach its grants. */
  hostIsLocal: boolean;
  handle: string;
  name: string;
  purpose: string;
  avatar: ManagedBotAvatar;
  runtime: ManagedBotRuntime;
  projects: readonly string[];
  skills: readonly string[];
}

export type ManagedBotPatch = Partial<Pick<NewManagedBot, 'handle' | 'name' | 'purpose' | 'avatar' | 'runtime' | 'projects' | 'skills'>>;

export type ManagedBotWriteOutcome =
  | { kind: 'saved'; bot: ManagedBotProfile; replayed: boolean }
  | { kind: 'operation-reused' }
  | { kind: 'unknown' }
  | { kind: 'stale'; revision: number }
  | { kind: 'archived' }
  | { kind: 'handle-taken'; by: { id: string; name: string; archived: boolean } };

interface ManagedBotRow {
  id: string;
  owner_id: string;
  host_id: string;
  host_label: string;
  handle: string;
  name: string;
  purpose: string;
  avatar: ManagedBotAvatar;
  harness: ManagedBotRuntime['harness'];
  model: string;
  effort: ManagedBotRuntime['effort'];
  skills: string;
  revision: number;
  created_at: number;
  updated_at: number;
  paused_at: number | null;
  archived_at: number | null;
}

/** The operation scope of a create, whose bot has no id yet. */
const CREATE_SCOPE = 'create';

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bots` (`id` text PRIMARY KEY NOT NULL, `owner_id` text NOT NULL, `host_id` text NOT NULL, `host_label` text NOT NULL, `handle` text NOT NULL, `name` text NOT NULL, `purpose` text NOT NULL, `avatar` text NOT NULL, `harness` text NOT NULL, `model` text NOT NULL, `effort` text NOT NULL, `skills` text NOT NULL, `revision` integer NOT NULL, `created_at` integer NOT NULL, `updated_at` integer NOT NULL, `paused_at` integer, `archived_at` integer)',
  'CREATE UNIQUE INDEX IF NOT EXISTS `managed_bots_host_handle` ON `managed_bots` (`host_id`, `handle`)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_projects` (`bot_id` text NOT NULL, `project_key` text NOT NULL, `host_local` integer NOT NULL, PRIMARY KEY (`bot_id`, `project_key`))',
  'CREATE TABLE IF NOT EXISTS `managed_bot_operations` (`host_id` text NOT NULL, `scope` text NOT NULL, `operation_id` text NOT NULL, `action` text NOT NULL, `fingerprint` text NOT NULL, `bot_id` text NOT NULL, `created_at` integer NOT NULL, PRIMARY KEY (`host_id`, `scope`, `operation_id`))',
  // PAN-8188: bots of linked computers that work here. Their profile is a copy, and the row here is not in any list.
  'CREATE TABLE IF NOT EXISTS `managed_bot_mirrors` (`bot_id` text PRIMARY KEY NOT NULL, `environment_id` text NOT NULL)',
  // PAN-8190: bots that add no new items.
  'CREATE TABLE IF NOT EXISTS `managed_bot_items_off` (`bot_id` text PRIMARY KEY NOT NULL, `at` integer NOT NULL)',
].join(';\n');

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLES);
    tableReady.add(db);
  }
  return db;
}

function statusOf(row: Pick<ManagedBotRow, 'paused_at' | 'archived_at'>): ManagedBotStatus {
  if (row.archived_at !== null) return 'archived';
  return row.paused_at !== null ? 'paused' : 'active';
}

const iso = (ms: number): string => new Date(ms).toISOString();

function fromRow(db: SqliteDatabase, row: ManagedBotRow): ManagedBotProfile {
  const projects = db.prepare('SELECT project_key FROM managed_bot_projects WHERE bot_id = ? ORDER BY project_key').all<{ project_key: string }>(row.id);
  return {
    id: row.id,
    ownerId: row.owner_id,
    hostId: row.host_id,
    hostLabel: row.host_label,
    handle: row.handle,
    name: row.name,
    purpose: row.purpose,
    avatar: row.avatar,
    runtime: { harness: row.harness, model: row.model, effort: row.effort },
    projects: projects.map((project) => project.project_key),
    skills: JSON.parse(row.skills) as string[],
    status: statusOf(row),
    ...(db.prepare('SELECT 1 FROM managed_bot_items_off WHERE bot_id = ?').get(row.id) ? { itemsOff: true as const } : {}),
    revision: row.revision,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    pausedAt: row.paused_at === null ? null : iso(row.paused_at),
    archivedAt: row.archived_at === null ? null : iso(row.archived_at),
  };
}

function selectBot(db: SqliteDatabase, id: string): ManagedBotRow | undefined {
  return db.prepare('SELECT * FROM managed_bots WHERE id = ?').get<ManagedBotRow>(id);
}

function handleHolder(db: SqliteDatabase, hostId: string, handle: string, exceptId: string): ManagedBotWriteOutcome | null {
  const row = db.prepare('SELECT * FROM managed_bots WHERE host_id = ? AND handle = ? AND id <> ?').get<ManagedBotRow>(hostId, handle, exceptId);
  return row ? { kind: 'handle-taken', by: { id: row.id, name: row.name, archived: row.archived_at !== null } } : null;
}

/** What an earlier request with this operation id did, or null when there was none. */
function replayOf(db: SqliteDatabase, hostId: string, scope: string, operation: ManagedBotOperation): ManagedBotWriteOutcome | null {
  const earlier = db.prepare('SELECT fingerprint, bot_id FROM managed_bot_operations WHERE host_id = ? AND scope = ? AND operation_id = ?')
    .get<{ fingerprint: string; bot_id: string }>(hostId, scope, operation.id);
  if (!earlier) return null;
  const row = earlier.fingerprint === operation.fingerprint ? selectBot(db, earlier.bot_id) : undefined;
  return row ? { kind: 'saved', bot: fromRow(db, row), replayed: true } : { kind: 'operation-reused' };
}

function recordOperation(db: SqliteDatabase, hostId: string, scope: string, action: ManagedBotAction, operation: ManagedBotOperation, botId: string, nowMs: number): void {
  db.prepare('INSERT INTO managed_bot_operations (host_id, scope, operation_id, action, fingerprint, bot_id, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(hostId, scope, operation.id, action, operation.fingerprint, botId, nowMs);
}

function writeProjects(db: SqliteDatabase, botId: string, hostIsLocal: boolean, projects: readonly string[]): void {
  db.prepare('DELETE FROM managed_bot_projects WHERE bot_id = ?').run(botId);
  const insert = db.prepare('INSERT INTO managed_bot_projects (bot_id, project_key, host_local) VALUES (?, ?, ?)');
  for (const project of projects) insert.run(botId, project, hostIsLocal ? 1 : 0);
}

/** The bot an earlier create with this operation id saved: a retry is answered before its input is checked again. */
export function replayedManagedBotCreate(hostId: string, operation: ManagedBotOperation): ManagedBotWriteOutcome | null {
  return replayOf(database(), hostId, CREATE_SCOPE, operation);
}

/** The same for a change of the bot `id`. */
export function replayedManagedBotChange(bot: Pick<ManagedBotProfile, 'hostId' | 'id'>, operation: ManagedBotOperation): ManagedBotWriteOutcome | null {
  return replayOf(database(), bot.hostId, bot.id, operation);
}

export function insertManagedBot(bot: NewManagedBot, operation: ManagedBotOperation, nowMs: number): ManagedBotWriteOutcome {
  const db = database();
  return db.transaction((): ManagedBotWriteOutcome => {
    const refused = replayOf(db, bot.hostId, CREATE_SCOPE, operation) ?? handleHolder(db, bot.hostId, bot.handle, bot.id);
    if (refused) return refused;
    db.prepare(`
      INSERT INTO managed_bots (
        id, owner_id, host_id, host_label, handle, name, purpose, avatar, harness, model, effort, skills,
        revision, created_at, updated_at, paused_at, archived_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, NULL, NULL)
    `).run(
      bot.id, bot.ownerId, bot.hostId, bot.hostLabel, bot.handle, bot.name, bot.purpose, bot.avatar,
      bot.runtime.harness, bot.runtime.model, bot.runtime.effort, JSON.stringify(bot.skills), nowMs, nowMs,
    );
    writeProjects(db, bot.id, bot.hostIsLocal, bot.projects);
    recordOperation(db, bot.hostId, CREATE_SCOPE, 'create', operation, bot.id, nowMs);
    return { kind: 'saved', bot: fromRow(db, selectBot(db, bot.id)!), replayed: false };
  })();
}

/** Compare-and-swap on the revision, with the replay check and the operation record around it. */
function change(
  id: string,
  revision: number,
  action: ManagedBotAction,
  operation: ManagedBotOperation,
  nowMs: number,
  write: (db: SqliteDatabase, row: ManagedBotRow) => ManagedBotWriteOutcome | null,
): ManagedBotWriteOutcome {
  const db = database();
  return db.transaction((): ManagedBotWriteOutcome => {
    const row = selectBot(db, id);
    if (!row) return { kind: 'unknown' };
    const replay = replayOf(db, row.host_id, id, operation);
    if (replay) return replay;
    if (row.revision !== revision) return { kind: 'stale', revision: row.revision };
    const refused = write(db, row);
    if (refused) return refused;
    db.prepare('UPDATE managed_bots SET revision = revision + 1, updated_at = ? WHERE id = ?').run(nowMs, id);
    recordOperation(db, row.host_id, id, action, operation, id, nowMs);
    return { kind: 'saved', bot: fromRow(db, selectBot(db, id)!), replayed: false };
  })();
}

export function updateManagedBot(
  id: string,
  revision: number,
  patch: ManagedBotPatch,
  hostIsLocal: boolean,
  operation: ManagedBotOperation,
  nowMs: number,
): ManagedBotWriteOutcome {
  return change(id, revision, 'edit', operation, nowMs, (db, row) => {
    if (row.archived_at !== null) return { kind: 'archived' };
    const handle = patch.handle ?? row.handle;
    const taken = handleHolder(db, row.host_id, handle, id);
    if (taken) return taken;
    db.prepare(`
      UPDATE managed_bots SET handle = ?, name = ?, purpose = ?, avatar = ?, harness = ?, model = ?, effort = ?, skills = ? WHERE id = ?
    `).run(
      handle,
      patch.name ?? row.name,
      patch.purpose ?? row.purpose,
      patch.avatar ?? row.avatar,
      patch.runtime?.harness ?? row.harness,
      patch.runtime?.model ?? row.model,
      patch.runtime?.effort ?? row.effort,
      patch.skills ? JSON.stringify(patch.skills) : row.skills,
      id,
    );
    if (patch.projects) writeProjects(db, id, hostIsLocal, patch.projects);
    return null;
  });
}

/** Pause and archive are independent: a restored bot is paused again if it was paused before. */
export function setManagedBotState(
  id: string,
  revision: number,
  action: Exclude<ManagedBotAction, 'create' | 'edit'>,
  operation: ManagedBotOperation,
  nowMs: number,
): ManagedBotWriteOutcome {
  return change(id, revision, action, operation, nowMs, (db, row) => {
    if (action === 'items-off') db.prepare('INSERT INTO managed_bot_items_off (bot_id, at) VALUES (?, ?) ON CONFLICT (bot_id) DO NOTHING').run(id, nowMs);
    if (action === 'items-on') db.prepare('DELETE FROM managed_bot_items_off WHERE bot_id = ?').run(id);
    if (row.archived_at !== null && (action === 'pause' || action === 'resume')) return { kind: 'archived' };
    const pausedAt = action === 'pause' ? row.paused_at ?? nowMs : action === 'resume' ? null : row.paused_at;
    const archivedAt = action === 'archive' ? row.archived_at ?? nowMs : action === 'restore' ? null : row.archived_at;
    db.prepare('UPDATE managed_bots SET paused_at = ?, archived_at = ? WHERE id = ?').run(pausedAt, archivedAt, id);
    return null;
  });
}

export function getManagedBot(id: string): ManagedBotProfile | null {
  const db = database();
  const row = selectBot(db, id);
  return row ? fromRow(db, row) : null;
}

/** The linked computer that keeps this bot, when only a copy of it is here (PAN-8188). */
export function managedBotMirrorOf(id: string): string | null {
  return database().prepare('SELECT environment_id FROM managed_bot_mirrors WHERE bot_id = ?').get<{ environment_id: string }>(id)?.environment_id ?? null;
}

/**
 * Takes over what a linked computer says about its own bot, so that a job of it can run here. False when a bot with
 * this id belongs to somebody else. It cannot take a handle or show up in a list, and a pause made here stays.
 */
export function mirrorManagedBot(bot: Pick<NewManagedBot, 'id' | 'hostId' | 'hostLabel' | 'name' | 'purpose' | 'runtime' | 'projects' | 'skills'>, environmentId: string, nowMs: number): boolean {
  const db = database();
  return db.transaction((): boolean => {
    if (selectBot(db, bot.id) && managedBotMirrorOf(bot.id) !== environmentId) return false;
    db.prepare(`
      INSERT INTO managed_bots (id, owner_id, host_id, host_label, handle, name, purpose, avatar, harness, model, effort, skills, revision, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'bot', ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT (id) DO UPDATE SET name = excluded.name, purpose = excluded.purpose, harness = excluded.harness, model = excluded.model,
        effort = excluded.effort, skills = excluded.skills, updated_at = excluded.updated_at
    `).run(
      // No handle of a bot here can contain an @.
      bot.id, `operator:${environmentId}`, bot.hostId, bot.hostLabel, `@${bot.id}`, bot.name, bot.purpose,
      bot.runtime.harness, bot.runtime.model, bot.runtime.effort, JSON.stringify(bot.skills), nowMs, nowMs,
    );
    db.prepare('INSERT INTO managed_bot_mirrors (bot_id, environment_id) VALUES (?, ?) ON CONFLICT (bot_id) DO NOTHING').run(bot.id, environmentId);
    // One thread names one project; the other threads keep theirs.
    const insert = db.prepare('INSERT INTO managed_bot_projects (bot_id, project_key, host_local) VALUES (?, ?, 1) ON CONFLICT (bot_id, project_key) DO NOTHING');
    for (const project of bot.projects) insert.run(bot.id, project);
    return true;
  })();
}

/** Every managed bot of this Overdeck, archived ones included, by name and then age. */
export function listManagedBots(): ManagedBotProfile[] {
  const db = database();
  return db.prepare('SELECT * FROM managed_bots WHERE id NOT IN (SELECT bot_id FROM managed_bot_mirrors) ORDER BY name COLLATE NOCASE, created_at, id').all<ManagedBotRow>()
    .map((row) => fromRow(db, row));
}

/** Whether work may be handed to the bot now. Null when no managed bot has this id. */
export function managedBotDispatchStatus(id: string): ManagedBotStatus | null {
  const row = selectBot(database(), id);
  return row ? statusOf(row) : null;
}
