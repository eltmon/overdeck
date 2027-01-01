/**
 * PAN-8194: the routes from connected chats and trackers to managed bots, in `overdeck.db`. This is the only module that
 * writes its tables. See docs/managed-bots/routes.md.
 *
 * - `managed_bot_routes`: one bot behind one connection. At most one active route for a bot and a connection, and for an own
 *   identity of a bot there. `managed_bot_route_places` has the places; a unique index gives each place one default bot.
 * - `managed_bot_route_threads`: which chat of the bot belongs to which person in which thread. The key is the provider, the
 *   connection, the bot, its computer, the place, the thread, the audience and the person. It ends with its route, or when an
 *   edit takes its place away, and is never used again, so a route that is made anew begins with new chats.
 * - `managed_bot_route_turns`: one message for one bot. It is stored before the event is acknowledged, and an event counts once
 *   for a bot. Its words are here only until they are in the chat of the bot.
 *
 * Every change is one immediate transaction with its history row. The history has ids, versions and fixed words only.
 */
import { MANAGED_BOT_ROUTE_DIRECT, type ManagedBotPrincipal, type ManagedBotRoute, type ManagedBotRouteFields, type ManagedBotRoutePlace, type ManagedBotRouteProvider, type ManagedBotRouteState } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { managedBotAuthorityDatabase } from './managed-bot-authority-records.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

export type NewManagedBotRoute = ManagedBotRouteFields & Pick<ManagedBotRoute, 'id' | 'botId' | 'hostId' | 'provider' | 'installationId'>;

export interface ManagedBotRouteRecord extends ManagedBotRoute {
  /** The grants that were made with the route. They go when it goes; a grant from before stays. */
  readonly grants: readonly string[];
}

export type ManagedBotRouteOutcome =
  | { readonly kind: 'saved'; readonly route: ManagedBotRouteRecord; readonly replayed: boolean }
  | { readonly kind: 'operation-reused' | 'unknown' | 'off' }
  | { readonly kind: 'stale'; readonly version: number }
  /** Another route has this already: the bot in the connection, the identity, or the place named `place`. */
  | { readonly kind: 'taken'; readonly what: 'bot' | 'identity' | 'place'; readonly place?: string };

/** Everybody in the place reads the thread, or only the person. */
export type ManagedBotRouteAudience = 'place' | 'direct';

export interface ManagedBotRouteThreadRecord {
  readonly id: string;
  readonly routeId: string;
  readonly provider: ManagedBotRouteProvider;
  readonly installationId: string;
  readonly botId: string;
  readonly hostId: string;
  readonly place: string;
  /** Empty for a place without threads. */
  readonly thread: string;
  readonly audience: ManagedBotRouteAudience;
  readonly person: ManagedBotPrincipal;
  /** The chat of the bot; null until the first message is in it. */
  readonly chatId: string | null;
  readonly endedAtMs: number | null;
  readonly createdAtMs: number;
}

export type ManagedBotRouteThreadKey = Pick<ManagedBotRouteThreadRecord, 'provider' | 'installationId' | 'place' | 'thread'>;

/** `accepted`: stored. `ready`: its text is complete. `asked`: in the chat of the bot. `over`: nothing more is to do. */
export type ManagedBotRouteTurnState = 'accepted' | 'ready' | 'asked' | 'over';

export interface ManagedBotRouteTurnRecord {
  readonly id: string;
  readonly threadId: string;
  readonly routeId: string;
  readonly botId: string;
  readonly eventId: string;
  /** The entry in To approve that the owner let through; null for a message of the owner. */
  readonly entryId: string | null;
  /** Where the chat's own relay knows the thread (`chat-rooms.ts`). */
  readonly roomKey: string;
  /** The issue, and for a pull request the commit it had; null outside a tracker. */
  readonly subject: string | null;
  readonly head: string | null;
  readonly state: ManagedBotRouteTurnState;
  /** Why it is over without an answer. A fixed word. */
  readonly code: string | null;
  readonly title: string | null;
  readonly text: string | null;
  readonly files: readonly string[];
  /** The message in the chat of the bot. */
  readonly messageId: string | null;
  readonly createdAtMs: number;
}

export interface NewManagedBotRouteTurn {
  readonly turnId: string;
  readonly threadId: string;
  readonly routeId: string;
  /** The project of the route when it was chosen for the message. */
  readonly projectKey: string | null;
  readonly person: ManagedBotPrincipal;
  readonly place: string;
  readonly thread: string;
  readonly audience: ManagedBotRouteAudience;
  readonly eventId: string;
  readonly entryId: string | null;
  readonly roomKey: string;
  readonly subject: string | null;
  readonly head: string | null;
  readonly title: string;
  readonly text: string;
}

interface RouteRow {
  id: string; bot_id: string; host_id: string; provider: ManagedBotRouteProvider; installation: string; identity: string | null; anywhere: number;
  project_key: string | null; grants: string; state: ManagedBotRouteState; version: number; created_at: number; updated_at: number;
}

interface ThreadRow {
  id: string; route_id: string; provider: ManagedBotRouteProvider; installation: string; bot_id: string; host_id: string; place: string; thread: string;
  audience: ManagedBotRouteAudience; person_kind: ManagedBotPrincipal['kind']; person_id: string; person_label: string; chat_id: string | null; ended_at: number | null; created_at: number;
}

interface TurnRow {
  id: string; thread_id: string; route_id: string; bot_id: string; event_id: string; entry_id: string | null; room_key: string; subject: string | null; head: string | null;
  state: ManagedBotRouteTurnState; code: string | null; title: string | null; text: string | null; files: string; message_id: string | null; created_at: number;
}

const CREATE_TABLES = [
  "CREATE TABLE IF NOT EXISTS `managed_bot_routes` (`id` text PRIMARY KEY NOT NULL, `bot_id` text NOT NULL, `host_id` text NOT NULL, `provider` text NOT NULL, `installation` text NOT NULL, `identity` text, `anywhere` integer NOT NULL, `project_key` text, `grants` text NOT NULL DEFAULT '[]', `state` text NOT NULL, `version` integer NOT NULL, `created_at` integer NOT NULL, `updated_at` integer NOT NULL)",
  "CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_routes_bot` ON `managed_bot_routes` (`provider`, `installation`, `bot_id`) WHERE `state` = 'active'",
  "CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_routes_identity` ON `managed_bot_routes` (`provider`, `installation`, `identity`) WHERE `state` = 'active' AND `identity` IS NOT NULL",
  // A tracker can name several bots for one repository, so only the place of a chat is the default of one bot (`is_default`).
  'CREATE TABLE IF NOT EXISTS `managed_bot_route_places` (`route_id` text NOT NULL, `provider` text NOT NULL, `installation` text NOT NULL, `place` text NOT NULL, `label` text NOT NULL, `is_default` integer NOT NULL, PRIMARY KEY (`route_id`, `place`))',
  'CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_route_places_default` ON `managed_bot_route_places` (`provider`, `installation`, `place`) WHERE `is_default` = 1',
  'CREATE TABLE IF NOT EXISTS `managed_bot_route_threads` (`id` text PRIMARY KEY NOT NULL, `route_id` text NOT NULL, `provider` text NOT NULL, `installation` text NOT NULL, `bot_id` text NOT NULL, `host_id` text NOT NULL, `place` text NOT NULL, `thread` text NOT NULL, `audience` text NOT NULL, `person_kind` text NOT NULL, `person_id` text NOT NULL, `person_label` text NOT NULL, `chat_id` text, `ended_at` integer, `created_at` integer NOT NULL)',
  'CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_route_threads_key` ON `managed_bot_route_threads` (`provider`, `installation`, `place`, `thread`, `audience`, `host_id`, `bot_id`, `person_kind`, `person_id`) WHERE `ended_at` IS NULL',
  'CREATE TABLE IF NOT EXISTS `managed_bot_route_turns` (`id` text PRIMARY KEY NOT NULL, `thread_id` text NOT NULL, `route_id` text NOT NULL, `host_id` text NOT NULL, `bot_id` text NOT NULL, `provider` text NOT NULL, `installation` text NOT NULL, `event_id` text NOT NULL, `entry_id` text, `room_key` text NOT NULL, `subject` text, `head` text, `state` text NOT NULL, `code` text, `title` text, `text` text, `files` text NOT NULL, `message_id` text, `created_at` integer NOT NULL, UNIQUE (`provider`, `installation`, `event_id`, `host_id`, `bot_id`))',
  "CREATE INDEX IF NOT EXISTS `managed_bot_route_turns_open` ON `managed_bot_route_turns` (`created_at`) WHERE `state` IN ('accepted', 'ready')",
  'CREATE INDEX IF NOT EXISTS `managed_bot_route_turns_thread` ON `managed_bot_route_turns` (`thread_id`, `created_at`)',
  'CREATE INDEX IF NOT EXISTS `managed_bot_route_turns_room` ON `managed_bot_route_turns` (`provider`, `installation`, `room_key`, `created_at`)',
  'CREATE INDEX IF NOT EXISTS `managed_bot_route_turns_head` ON `managed_bot_route_turns` (`head`) WHERE `head` IS NOT NULL',
  'CREATE TABLE IF NOT EXISTS `managed_bot_route_history` (`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `route_id` text NOT NULL, `host_id` text NOT NULL, `bot_id` text NOT NULL, `version` integer NOT NULL, `action` text NOT NULL, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, `at` integer NOT NULL, UNIQUE (`host_id`, `bot_id`, `operation_id`))',
  ...['UPDATE', 'DELETE'].map((verb) => `CREATE TRIGGER IF NOT EXISTS \`managed_bot_route_history_no_${verb.toLowerCase()}\` BEFORE ${verb} ON \`managed_bot_route_history\` BEGIN SELECT RAISE(ABORT, 'managed_bot_route_history is append-only'); END`),
].join(';\n');

const tableReady = new WeakSet<SqliteDatabase>();

/** For `managed-bot-route-deliveries.ts`, which keeps its table beside these. */
export function managedBotRouteDatabase(): SqliteDatabase {
  const db = managedBotAuthorityDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLES);
    tableReady.add(db);
  }
  return db;
}

const iso = (ms: number): string => new Date(ms).toISOString();

function routeFromRow(db: SqliteDatabase, row: RouteRow): ManagedBotRouteRecord {
  return {
    id: row.id, botId: row.bot_id, hostId: row.host_id, provider: row.provider, installationId: row.installation, identity: row.identity, anywhere: row.anywhere === 1,
    places: db.prepare('SELECT place AS id, label FROM managed_bot_route_places WHERE route_id = ? ORDER BY label, place').all<ManagedBotRoutePlace>(row.id),
    projectKey: row.project_key, grants: JSON.parse(row.grants) as string[], state: row.state, version: row.version, createdAt: iso(row.created_at), updatedAt: iso(row.updated_at),
  };
}

const threadFromRow = (row: ThreadRow): ManagedBotRouteThreadRecord => ({
  id: row.id, routeId: row.route_id, provider: row.provider, installationId: row.installation, botId: row.bot_id, hostId: row.host_id, place: row.place, thread: row.thread, audience: row.audience,
  person: { kind: row.person_kind, id: row.person_id, label: row.person_label }, chatId: row.chat_id, endedAtMs: row.ended_at, createdAtMs: row.created_at,
});

const turnFromRow = (row: TurnRow): ManagedBotRouteTurnRecord => ({
  id: row.id, threadId: row.thread_id, routeId: row.route_id, botId: row.bot_id, eventId: row.event_id, entryId: row.entry_id, roomKey: row.room_key, subject: row.subject, head: row.head,
  state: row.state, code: row.code, title: row.title, text: row.text, files: JSON.parse(row.files) as string[], messageId: row.message_id, createdAtMs: row.created_at,
});

export function getManagedBotRoute(id: string): ManagedBotRouteRecord | null {
  const db = managedBotRouteDatabase();
  const row = db.prepare('SELECT * FROM managed_bot_routes WHERE id = ?').get<RouteRow>(id);
  return row ? routeFromRow(db, row) : null;
}

/** The active routes, of one connection when it is named. */
export function listManagedBotRoutes(of?: Pick<ManagedBotRoute, 'provider' | 'installationId'>): ManagedBotRouteRecord[] {
  const db = managedBotRouteDatabase();
  const rows = of
    ? db.prepare("SELECT * FROM managed_bot_routes WHERE state = 'active' AND provider = ? AND installation = ? ORDER BY created_at, id").all<RouteRow>(of.provider, of.installationId)
    : db.prepare("SELECT * FROM managed_bot_routes WHERE state = 'active' ORDER BY created_at, id").all<RouteRow>();
  return rows.map((row) => routeFromRow(db, row));
}

/** What an earlier try with this operation id made; null for a new one. */
function replayOf(db: SqliteDatabase, { hostId, botId }: Pick<ManagedBotRoute, 'hostId' | 'botId'>, operation: ManagedBotOperation): ManagedBotRouteOutcome | null {
  const earlier = db.prepare('SELECT route_id, fingerprint FROM managed_bot_route_history WHERE host_id = ? AND bot_id = ? AND operation_id = ?').get<{ route_id: string; fingerprint: string }>(hostId, botId, operation.id);
  if (!earlier) return null;
  return earlier.fingerprint === operation.fingerprint ? { kind: 'saved', route: getManagedBotRoute(earlier.route_id)!, replayed: true } : { kind: 'operation-reused' };
}

/** Which active route of another bot, or another one of this bot, has it already. */
function takenBy(db: SqliteDatabase, route: NewManagedBotRoute, isChat: boolean): Extract<ManagedBotRouteOutcome, { kind: 'taken' }> | null {
  const at = [route.provider, route.installationId, route.id] as const;
  if (db.prepare("SELECT 1 FROM managed_bot_routes WHERE state = 'active' AND provider = ? AND installation = ? AND id <> ? AND bot_id = ?").get(...at, route.botId)) return { kind: 'taken', what: 'bot' };
  if (route.identity !== null && db.prepare("SELECT 1 FROM managed_bot_routes WHERE state = 'active' AND provider = ? AND installation = ? AND id <> ? AND identity = ?").get(...at, route.identity)) return { kind: 'taken', what: 'identity' };
  const place = isChat ? route.places.find(({ id }) => db.prepare('SELECT 1 FROM managed_bot_route_places WHERE is_default = 1 AND provider = ? AND installation = ? AND route_id <> ? AND place = ?').get(...at, id)) : undefined;
  return place ? { kind: 'taken', what: 'place', place: place.label } : null;
}

function writePlaces(db: SqliteDatabase, { id, provider, installationId, places }: NewManagedBotRoute, isChat: boolean): void {
  db.prepare('DELETE FROM managed_bot_route_places WHERE route_id = ?').run(id);
  for (const place of places) {
    db.prepare('INSERT INTO managed_bot_route_places (route_id, provider, installation, place, label, is_default) VALUES (?, ?, ?, ?, ?, ?)').run(id, provider, installationId, place.id, place.label, isChat ? 1 : 0);
  }
}

function addHistory(db: SqliteDatabase, route: Pick<ManagedBotRoute, 'id' | 'hostId' | 'botId' | 'version'>, action: string, operation: ManagedBotOperation, nowMs: number): void {
  db.prepare('INSERT INTO managed_bot_route_history (route_id, host_id, bot_id, version, action, operation_id, fingerprint, at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
    .run(route.id, route.hostId, route.botId, route.version, action, operation.id, operation.fingerprint, nowMs);
}

/** The place is one of those that were chosen for the route. */
export const isPlaceOfManagedBotRoute = ({ places }: Pick<ManagedBotRouteFields, 'places'>, place: string, isDirect: boolean): boolean => places.some(({ id }) => id === (isDirect ? MANAGED_BOT_ROUTE_DIRECT : place));

/** The same for the server of Discord that the channel `<server>/<channel>` is in (PAN-8195). */
export const isServerOfManagedBotRoute = ({ places }: Pick<ManagedBotRouteFields, 'places'>, place: string, isDirect: boolean): boolean => !isDirect && places.some(({ id }) => place.startsWith(`${id}/`));

/** The bot works in this place at all. */
export const isInManagedBotRoute = (route: Pick<ManagedBotRouteFields, 'places' | 'anywhere'>, place: string, isDirect: boolean): boolean => route.anywhere || isPlaceOfManagedBotRoute(route, place, isDirect) || isServerOfManagedBotRoute(route, place, isDirect);

/** Ends the threads that do not go on. What is not in the chat of the bot yet never gets there. */
function endThreads(db: SqliteDatabase, routeId: string, nowMs: number, goesOn: (thread: ManagedBotRouteThreadRecord) => boolean = () => false): void {
  for (const thread of db.prepare('SELECT * FROM managed_bot_route_threads WHERE route_id = ? AND ended_at IS NULL').all<ThreadRow>(routeId).map(threadFromRow)) {
    if (goesOn(thread)) continue;
    db.prepare('UPDATE managed_bot_route_threads SET ended_at = ? WHERE id = ?').run(nowMs, thread.id);
    db.prepare("UPDATE managed_bot_route_turns SET state = 'over', code = 'route-off', text = NULL, title = NULL WHERE thread_id = ? AND state IN ('accepted', 'ready')").run(thread.id);
  }
}

/** `grant` makes the grants of the people in the same transaction and answers their ids. */
export function insertManagedBotRoute(route: NewManagedBotRoute, isChat: boolean, operation: ManagedBotOperation, nowMs: number, grant: () => readonly string[]): ManagedBotRouteOutcome {
  const db = managedBotRouteDatabase();
  return db.transaction((): ManagedBotRouteOutcome => {
    const before = replayOf(db, route, operation) ?? takenBy(db, route, isChat);
    if (before) return before;
    db.prepare("INSERT INTO managed_bot_routes (id, bot_id, host_id, provider, installation, identity, anywhere, project_key, grants, state, version, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?)")
      .run(route.id, route.botId, route.hostId, route.provider, route.installationId, route.identity, route.anywhere ? 1 : 0, route.projectKey, JSON.stringify(grant()), nowMs, nowMs);
    writePlaces(db, route, isChat);
    addHistory(db, { ...route, version: 1 }, 'connected', operation, nowMs);
    return { kind: 'saved', route: getManagedBotRoute(route.id)!, replayed: false };
  })();
}

/** Edits the route the caller looked at. `grants` runs in the transaction and answers the grants it has from now on. */
export function updateManagedBotRoute(
  id: string, version: number, next: ManagedBotRouteFields, isChat: boolean, operation: ManagedBotOperation, nowMs: number, grants: (before: ManagedBotRouteRecord) => readonly string[],
): ManagedBotRouteOutcome {
  const db = managedBotRouteDatabase();
  return db.transaction((): ManagedBotRouteOutcome => {
    const before = getManagedBotRoute(id);
    if (!before) return { kind: 'unknown' };
    const replay = replayOf(db, before, operation);
    if (replay) return replay;
    if (before.state === 'off') return { kind: 'off' };
    if (before.version !== version) return { kind: 'stale', version: before.version };
    const after = { ...before, ...next };
    const taken = takenBy(db, after, isChat);
    if (taken) return taken;
    db.prepare('UPDATE managed_bot_routes SET identity = ?, anywhere = ?, project_key = ?, grants = ?, version = version + 1, updated_at = ? WHERE id = ?')
      .run(after.identity, after.anywhere ? 1 : 0, after.projectKey, JSON.stringify(grants(before)), nowMs, id);
    writePlaces(db, after, isChat);
    // A chat stays with its project, so the next message begins another one. Where the bot may not work any more, its threads end.
    endThreads(db, id, nowMs, ({ place, audience }) => after.projectKey === before.projectKey && isInManagedBotRoute(after, place, audience === 'direct'));
    addHistory(db, { ...before, version: version + 1 }, 'edited', operation, nowMs);
    return { kind: 'saved', route: getManagedBotRoute(id)!, replayed: false };
  })();
}

/**
 * Ends a route, and with it every thread and every message that is not in the chat of the bot yet. `also` runs in the same
 * transaction: it takes the grants away, and a switch makes the route of the other bot there.
 */
export function endManagedBotRoute(id: string, version: number, action: 'disconnected' | 'switched', operation: ManagedBotOperation, nowMs: number, also: (before: ManagedBotRouteRecord) => void): ManagedBotRouteOutcome {
  const db = managedBotRouteDatabase();
  return db.transaction((): ManagedBotRouteOutcome => {
    const before = getManagedBotRoute(id);
    if (!before) return { kind: 'unknown' };
    const replay = replayOf(db, before, operation);
    if (replay) return replay;
    if (before.state === 'off') return { kind: 'off' };
    if (before.version !== version) return { kind: 'stale', version: before.version };
    db.prepare("UPDATE managed_bot_routes SET state = 'off', version = version + 1, updated_at = ? WHERE id = ?").run(nowMs, id);
    db.prepare('UPDATE managed_bot_route_places SET is_default = 0 WHERE route_id = ?').run(id);
    endThreads(db, id, nowMs);
    addHistory(db, { ...before, version: version + 1 }, action, operation, nowMs);
    also(before);
    return { kind: 'saved', route: getManagedBotRoute(id)!, replayed: false };
  })();
}

/** The bots that somebody talks to in this thread, each once. */
export function managedBotRoutesInThread({ provider, installationId, place, thread }: ManagedBotRouteThreadKey): string[] {
  return managedBotRouteDatabase().prepare('SELECT DISTINCT route_id AS id FROM managed_bot_route_threads WHERE provider = ? AND installation = ? AND place = ? AND thread = ? AND ended_at IS NULL')
    .all<{ id: string }>(provider, installationId, place, thread).map(({ id }) => id);
}

/** How many people and bots share this thread. */
export function countManagedBotRouteThreads({ provider, installationId, place, thread }: ManagedBotRouteThreadKey): number {
  return managedBotRouteDatabase().prepare('SELECT COUNT(*) AS n FROM managed_bot_route_threads WHERE provider = ? AND installation = ? AND place = ? AND thread = ? AND ended_at IS NULL')
    .get<{ n: number }>(provider, installationId, place, thread)!.n;
}

export function getManagedBotRouteThread(id: string): ManagedBotRouteThreadRecord | null {
  const row = managedBotRouteDatabase().prepare('SELECT * FROM managed_bot_route_threads WHERE id = ?').get<ThreadRow>(id);
  return row ? threadFromRow(row) : null;
}

/** The chat that this person has with the bot in this thread already. */
export function managedBotRouteChatOf(routeId: string, { place, thread }: Pick<ManagedBotRouteThreadKey, 'place' | 'thread'>, audience: ManagedBotRouteAudience, personId: string): string | null {
  return managedBotRouteDatabase().prepare('SELECT chat_id AS id FROM managed_bot_route_threads WHERE route_id = ? AND place = ? AND thread = ? AND audience = ? AND person_id = ? AND ended_at IS NULL')
    .get<{ id: string | null }>(routeId, place, thread, audience, personId)?.id ?? null;
}

export function bindManagedBotRouteThread(id: string, chatId: string): void {
  managedBotRouteDatabase().prepare('UPDATE managed_bot_route_threads SET chat_id = ? WHERE id = ?').run(chatId, id);
}

/**
 * Stores a message for a bot, and the thread of its person when there is none. Null when the route ended meanwhile, does not have
 * the place any more, or has another project now. The same event for the same bot gives the first one back.
 */
export function acceptManagedBotRouteTurn(turn: NewManagedBotRouteTurn, nowMs: number): { turn: ManagedBotRouteTurnRecord; thread: ManagedBotRouteThreadRecord; replayed: boolean } | null {
  const db = managedBotRouteDatabase();
  return db.transaction(() => {
    const route = getManagedBotRoute(turn.routeId);
    if (route?.state !== 'active') return null;
    const { provider, installationId, hostId, botId } = route;
    const earlier = db.prepare('SELECT * FROM managed_bot_route_turns WHERE provider = ? AND installation = ? AND event_id = ? AND host_id = ? AND bot_id = ?').get<TurnRow>(provider, installationId, turn.eventId, hostId, botId);
    if (earlier) return { turn: turnFromRow(earlier), thread: getManagedBotRouteThread(earlier.thread_id)!, replayed: true };
    if (route.projectKey !== turn.projectKey || !isInManagedBotRoute(route, turn.place, turn.audience === 'direct')) return null;
    const key = [provider, installationId, turn.place, turn.thread, turn.audience, hostId, botId, turn.person.kind, turn.person.id] as const;
    db.prepare(`
      INSERT INTO managed_bot_route_threads (id, route_id, provider, installation, place, thread, audience, host_id, bot_id, person_kind, person_id, person_label, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
    `).run(turn.threadId, route.id, ...key, turn.person.label, nowMs);
    const thread = threadFromRow(db.prepare(`
      SELECT * FROM managed_bot_route_threads WHERE provider = ? AND installation = ? AND place = ? AND thread = ? AND audience = ? AND host_id = ? AND bot_id = ? AND person_kind = ? AND person_id = ? AND ended_at IS NULL
    `).get<ThreadRow>(...key)!);
    db.prepare(`
      INSERT INTO managed_bot_route_turns (id, thread_id, route_id, host_id, bot_id, provider, installation, event_id, entry_id, room_key, subject, head, state, title, text, files, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'accepted', ?, ?, '[]', ?)
    `).run(turn.turnId, thread.id, route.id, hostId, botId, provider, installationId, turn.eventId, turn.entryId, turn.roomKey, turn.subject, turn.head, turn.title, turn.text, nowMs);
    return { turn: getManagedBotRouteTurn(turn.turnId)!, thread, replayed: false };
  })();
}

export function getManagedBotRouteTurn(id: string): ManagedBotRouteTurnRecord | null {
  const row = managedBotRouteDatabase().prepare('SELECT * FROM managed_bot_route_turns WHERE id = ?').get<TurnRow>(id);
  return row ? turnFromRow(row) : null;
}

/** The messages that are not in the chat of their bot yet, oldest first. */
export function listOpenManagedBotRouteTurns(): ManagedBotRouteTurnRecord[] {
  return managedBotRouteDatabase().prepare("SELECT * FROM managed_bot_route_turns WHERE state IN ('accepted', 'ready') ORDER BY created_at, id").all<TurnRow>().map(turnFromRow);
}

/** Keeps the complete text, so that every later try sends exactly the same. */
export function readyManagedBotRouteTurn(id: string, text: string, files: readonly string[]): ManagedBotRouteTurnRecord {
  managedBotRouteDatabase().prepare("UPDATE managed_bot_route_turns SET state = 'ready', text = ?, files = ? WHERE id = ? AND state = 'accepted'").run(text, JSON.stringify(files), id);
  return getManagedBotRouteTurn(id)!;
}

/** What was asked of one bot in one thread, by one person when they are named, newest first. */
export function listManagedBotRouteTurnsInThread(routeId: string, { place, thread }: Pick<ManagedBotRouteThreadKey, 'place' | 'thread'>, personId?: string): ManagedBotRouteTurnRecord[] {
  return managedBotRouteDatabase().prepare(`
    SELECT u.* FROM managed_bot_route_turns u JOIN managed_bot_route_threads t ON t.id = u.thread_id
    WHERE t.route_id = ? AND t.place = ? AND t.thread = ? AND t.ended_at IS NULL AND (? IS NULL OR t.person_id = ?) ORDER BY u.created_at DESC, u.id
  `).all<TurnRow>(routeId, place, thread, personId ?? null, personId ?? null).map(turnFromRow);
}

/** The route whose bot was asked last from this room, such as one session of Linear. */
export function managedBotRouteOfRoom({ provider, installationId }: Pick<ManagedBotRoute, 'provider' | 'installationId'>, roomKey: string): string | null {
  return managedBotRouteDatabase().prepare('SELECT route_id AS id FROM managed_bot_route_turns WHERE provider = ? AND installation = ? AND room_key = ? ORDER BY created_at DESC, rowid DESC LIMIT 1')
    .get<{ id: string }>(provider, installationId, roomKey)?.id ?? null;
}

/** The messages about a pull request that were written when it had this commit. */
export function listManagedBotRouteTurnsAt(subjectPrefix: string, head: string): ManagedBotRouteTurnRecord[] {
  return managedBotRouteDatabase().prepare("SELECT * FROM managed_bot_route_turns WHERE provider = 'github' AND head = ? ORDER BY created_at, id")
    .all<TurnRow>(head).map(turnFromRow).filter(({ subject }) => subject?.startsWith(subjectPrefix));
}

/** The messages of the ended threads of a route that are in the chats of its bot and may still be worked on. */
export function listEndedManagedBotRouteMessages(routeId: string): string[] {
  return managedBotRouteDatabase().prepare(`
    SELECT u.message_id AS id FROM managed_bot_route_turns u JOIN managed_bot_route_threads t ON t.id = u.thread_id WHERE u.route_id = ? AND u.state = 'asked' AND t.ended_at IS NOT NULL ORDER BY u.created_at
  `).all<{ id: string }>(routeId).map(({ id }) => id);
}

/** The words are in the chat of the bot, or nobody gets them; here they go. False: it was over already. */
export function settleManagedBotRouteTurn(id: string, to: { readonly messageId: string } | { readonly code: string }): boolean {
  const [state, messageId, code] = 'messageId' in to ? ['asked', to.messageId, null] : ['over', null, to.code];
  return managedBotRouteDatabase().prepare("UPDATE managed_bot_route_turns SET state = ?, message_id = ?, code = ?, text = NULL, title = NULL WHERE id = ? AND state IN ('accepted', 'ready')").run(state, messageId, code, id).changes === 1;
}
