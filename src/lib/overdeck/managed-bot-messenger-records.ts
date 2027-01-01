/**
 * PAN-8195: the Telegram and Discord bots that the operator connected, and the Feishu and Lark apps and the Messages accounts
 * (PAN-8196), in `overdeck.db`. This and `managed-bot-localchat-records.ts` are the only modules that write its
 * tables. See docs/managed-bots/messengers.md.
 *
 * - `managed_bot_messengers`: one bot of a service, with its version, its owner, how its receiver does, and the cursor: how far its
 *   messages were taken. The cursor moves only after a message is stored, and only then the service forgets it.
 * - `managed_bot_messenger_bindings`: the tenant of an app in Feishu or Lark, or the account in Messages, as the operator confirmed it.
 * - `managed_bot_messenger_chats`, `managed_bot_messenger_sends`: see `managed-bot-localchat-records.ts`.
 * - `managed_bot_messenger_people`: who linked their account with a code. It is a list, and no access to a named bot.
 * - `managed_bot_messenger_places` and `managed_bot_messenger_roles`: where the bot is, and the roles of its servers in Discord. Only for the lists of the setup.
 * - `managed_bot_messenger_codes`: the SHA-256 of a code, which counts once and for a short time.
 * - `managed_bot_messenger_events`: the events that were taken, so that a repeated one does nothing.
 * - `managed_bot_messenger_roots`: to which thread a message of a group without topics belongs.
 * - `managed_bot_messenger_posts`: each part of each post. Neither service can be asked later whether one arrived, so the state
 *   here is the only answer: `sending` is stored before it goes out, and one that stayed so is unsure.
 * - `managed_bot_messenger_history`: every change with its operation id.
 *
 * One process receives for a bot. It holds a lease in the row, which the next one takes over when it was not renewed.
 *
 * The token is never here (`managed-bot-messenger-secrets.ts`), and neither are the words of a message.
 */
import { createHash, randomBytes } from 'node:crypto';

import type { ManagedBotMessengerBinding, ManagedBotMessengerCheckLine, ManagedBotMessengerHealth, ManagedBotMessengerIdentity, ManagedBotMessengerPerson, ManagedBotMessengerProvider } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { managedBotAuthorityDatabase } from './managed-bot-authority-records.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

export interface ManagedBotMessengerRef {
  readonly provider: ManagedBotMessengerProvider;
  readonly installationId: string;
}

export interface ManagedBotMessengerRecord extends ManagedBotMessengerIdentity {
  readonly state: 'active' | 'off';
  readonly version: number;
  readonly health: ManagedBotMessengerHealth;
  readonly hostId: string;
  readonly hostLabel: string;
  readonly owner: ManagedBotMessengerPerson | null;
  /** JSON of the adapter; null before the first message. */
  readonly cursor: string | null;
  readonly cursorAtMs: number | null;
  readonly lastReceivedAtMs: number | null;
  readonly skipped: number;
  readonly createdAtMs: number;
}

export type ManagedBotMessengerOutcome =
  | { readonly kind: 'saved'; readonly messenger: ManagedBotMessengerRecord; readonly replayed: boolean }
  | { readonly kind: 'operation-reused' | 'unknown' | 'off' | 'connected' }
  | { readonly kind: 'stale'; readonly version: number };

interface Row {
  provider: ManagedBotMessengerProvider; installation: string; username: string; name: string; link: string; checks: string; state: 'active' | 'off'; version: number;
  health: ManagedBotMessengerHealth; host_id: string; host_label: string; owner_id: string | null; owner_label: string | null; cursor: string | null; cursor_at: number | null;
  received_at: number | null; skipped: number; created_at: number; binding: string | null;
}

const KEY = '`provider` text NOT NULL, `installation` text NOT NULL';
const CREATE_TABLES = [
  `CREATE TABLE IF NOT EXISTS \`managed_bot_messengers\` (${KEY}, \`username\` text NOT NULL, \`name\` text NOT NULL, \`link\` text NOT NULL, \`checks\` text NOT NULL, \`state\` text NOT NULL, \`version\` integer NOT NULL, \`health\` text NOT NULL, \`host_id\` text NOT NULL, \`host_label\` text NOT NULL, \`owner_id\` text, \`owner_label\` text, \`cursor\` text, \`cursor_at\` integer, \`received_at\` integer, \`skipped\` integer NOT NULL DEFAULT 0, \`receiver\` text, \`receiver_until\` integer, \`created_at\` integer NOT NULL, PRIMARY KEY (\`provider\`, \`installation\`))`,
  `CREATE TABLE IF NOT EXISTS \`managed_bot_messenger_bindings\` (${KEY}, \`binding\` text NOT NULL, PRIMARY KEY (\`provider\`, \`installation\`))`,
  `CREATE TABLE IF NOT EXISTS \`managed_bot_messenger_chats\` (${KEY}, \`chat\` text NOT NULL, \`members\` text NOT NULL, \`is_direct\` integer NOT NULL, \`at\` integer NOT NULL, PRIMARY KEY (\`provider\`, \`installation\`, \`chat\`))`,
  `CREATE TABLE IF NOT EXISTS \`managed_bot_messenger_sends\` (\`id\` integer PRIMARY KEY AUTOINCREMENT NOT NULL, ${KEY}, \`chat\` text NOT NULL, \`after_row\` integer NOT NULL, \`hash\` text NOT NULL, \`guid\` text, \`at\` integer NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS \`managed_bot_messenger_people\` (${KEY}, \`person\` text NOT NULL, \`label\` text NOT NULL, \`linked_at\` integer NOT NULL, PRIMARY KEY (\`provider\`, \`installation\`, \`person\`))`,
  `CREATE TABLE IF NOT EXISTS \`managed_bot_messenger_places\` (${KEY}, \`place\` text NOT NULL, \`label\` text NOT NULL, \`seen_at\` integer NOT NULL, PRIMARY KEY (\`provider\`, \`installation\`, \`place\`))`,
  `CREATE TABLE IF NOT EXISTS \`managed_bot_messenger_roles\` (${KEY}, \`role\` text NOT NULL, \`label\` text NOT NULL, PRIMARY KEY (\`provider\`, \`installation\`, \`role\`))`,
  `CREATE TABLE IF NOT EXISTS \`managed_bot_messenger_codes\` (\`hash\` text PRIMARY KEY NOT NULL, ${KEY}, \`purpose\` text NOT NULL, \`expires_at\` integer NOT NULL)`,
  `CREATE TABLE IF NOT EXISTS \`managed_bot_messenger_events\` (${KEY}, \`event\` text NOT NULL, \`at\` integer NOT NULL, PRIMARY KEY (\`provider\`, \`installation\`, \`event\`))`,
  `CREATE TABLE IF NOT EXISTS \`managed_bot_messenger_roots\` (${KEY}, \`place\` text NOT NULL, \`message\` text NOT NULL, \`root\` text NOT NULL, \`at\` integer NOT NULL, PRIMARY KEY (\`provider\`, \`installation\`, \`place\`, \`message\`))`,
  `CREATE TABLE IF NOT EXISTS \`managed_bot_messenger_posts\` (${KEY}, \`post\` text NOT NULL, \`part\` integer NOT NULL, \`parts\` integer NOT NULL, \`state\` text NOT NULL, \`at\` integer NOT NULL, PRIMARY KEY (\`provider\`, \`installation\`, \`post\`, \`part\`))`,
  `CREATE TABLE IF NOT EXISTS \`managed_bot_messenger_history\` (\`seq\` integer PRIMARY KEY AUTOINCREMENT NOT NULL, ${KEY}, \`version\` integer NOT NULL, \`action\` text NOT NULL, \`operation_id\` text NOT NULL UNIQUE, \`fingerprint\` text NOT NULL, \`at\` integer NOT NULL)`,
].join(';\n');

/** Telegram keeps an update for a day, and a post is over after a day. */
const KEEP_MS = 7 * 86_400_000;
const KEEP_ROOTS_MS = 90 * 86_400_000;
const PLACES_MAX = 500;
export const MANAGED_BOT_MESSENGER_PEOPLE_MAX = 200;

const tableReady = new WeakSet<SqliteDatabase>();

export function managedBotMessengerDatabase(): SqliteDatabase {
  const db = managedBotAuthorityDatabase();
  if (!tableReady.has(db)) {
    db.exec(CREATE_TABLES);
    tableReady.add(db);
  }
  return db;
}

const database = managedBotMessengerDatabase;

const fromRow = (row: Row): ManagedBotMessengerRecord => ({
  provider: row.provider, installationId: row.installation, username: row.username, name: row.name, link: row.link, checks: JSON.parse(row.checks) as ManagedBotMessengerCheckLine[],
  state: row.state, version: row.version, health: row.health, hostId: row.host_id, hostLabel: row.host_label, owner: row.owner_id === null ? null : { id: row.owner_id, label: row.owner_label ?? row.owner_id },
  cursor: row.cursor, cursorAtMs: row.cursor_at, lastReceivedAtMs: row.received_at, skipped: row.skipped, createdAtMs: row.created_at,
  binding: row.binding === null ? null : JSON.parse(row.binding) as ManagedBotMessengerBinding,
});

const SELECT = 'SELECT m.*, b.binding FROM managed_bot_messengers m LEFT JOIN managed_bot_messenger_bindings b ON b.provider = m.provider AND b.installation = m.installation';

export function getManagedBotMessenger({ provider, installationId }: ManagedBotMessengerRef): ManagedBotMessengerRecord | null {
  const row = database().prepare(`${SELECT} WHERE m.provider = ? AND m.installation = ?`).get<Row>(provider, installationId);
  return row ? fromRow(row) : null;
}

/** Those that are connected now. */
export function listManagedBotMessengers(): ManagedBotMessengerRecord[] {
  return database().prepare(`${SELECT} WHERE m.state = 'active' ORDER BY m.created_at, m.installation`).all<Row>().map(fromRow);
}

// ---- changes of the operator ----

function replayOf(db: SqliteDatabase, { provider, installationId }: ManagedBotMessengerRef, operation: ManagedBotOperation): ManagedBotMessengerOutcome | null {
  const earlier = db.prepare('SELECT provider, installation, fingerprint FROM managed_bot_messenger_history WHERE operation_id = ?').get<{ provider: string; installation: string; fingerprint: string }>(operation.id);
  if (!earlier) return null;
  const isSame = earlier.provider === provider && earlier.installation === installationId && earlier.fingerprint === operation.fingerprint;
  return isSame ? { kind: 'saved', messenger: getManagedBotMessenger({ provider, installationId })!, replayed: true } : { kind: 'operation-reused' };
}

function addHistory(db: SqliteDatabase, { provider, installationId }: ManagedBotMessengerRef, version: number, action: string, operation: ManagedBotOperation, nowMs: number): void {
  db.prepare('INSERT INTO managed_bot_messenger_history (provider, installation, version, action, operation_id, fingerprint, at) VALUES (?, ?, ?, ?, ?, ?, ?)')
    .run(provider, installationId, version, action, operation.id, operation.fingerprint, nowMs);
}

/** What a connect or a new token would meet, read before anything is changed at the service. Null: nothing. */
export function managedBotMessengerConflict(ref: ManagedBotMessengerRef, version: number | null, operation: ManagedBotOperation): ManagedBotMessengerOutcome | null {
  const db = database();
  const replay = replayOf(db, ref, operation);
  if (replay) return replay;
  const before = getManagedBotMessenger(ref);
  if (version === null) return before?.state === 'active' ? { kind: 'connected' } : null;
  if (!before) return { kind: 'unknown' };
  if (before.state === 'off') return { kind: 'off' };
  return before.version === version ? null : { kind: 'stale', version: before.version };
}

/**
 * Connects a bot, or gives a connected one its new token (`version`); `host` receives for it from then on. A bot that is connected
 * again after it was disconnected begins with nobody on its list and without a cursor, so that nothing from before belongs to it.
 *
 * The cursor of Messages is the number of a row on one Mac. So on another Mac there is none, and the open sends can be any row there.
 */
export function saveManagedBotMessenger(
  identity: ManagedBotMessengerIdentity, host: { readonly id: string; readonly label: string }, version: number | null, operation: ManagedBotOperation, nowMs: number,
): ManagedBotMessengerOutcome {
  const db = database();
  return db.transaction((): ManagedBotMessengerOutcome => {
    const conflict = managedBotMessengerConflict(identity, version, operation);
    if (conflict) return conflict;
    const { provider, installationId, username, name, link, checks, binding } = identity;
    const before = getManagedBotMessenger(identity);
    const next = (before?.version ?? 0) + 1;
    if (version === null) {
      forget(db, identity);
      db.prepare('DELETE FROM managed_bot_messengers WHERE provider = ? AND installation = ?').run(provider, installationId);
      db.prepare("INSERT INTO managed_bot_messengers (provider, installation, username, name, link, checks, state, version, health, host_id, host_label, created_at) VALUES (?, ?, ?, ?, ?, ?, 'active', ?, 'starting', ?, ?, ?)")
        .run(provider, installationId, username, name, link, JSON.stringify(checks), next, host.id, host.label, nowMs);
    } else {
      db.prepare("UPDATE managed_bot_messengers SET username = ?, name = ?, link = ?, checks = ?, version = ?, health = 'starting', host_id = ?, host_label = ? WHERE provider = ? AND installation = ?")
        .run(username, name, link, JSON.stringify(checks), next, host.id, host.label, provider, installationId);
      if (provider === 'imessage' && before?.hostId !== host.id) {
        db.prepare('UPDATE managed_bot_messengers SET cursor = NULL, cursor_at = NULL WHERE provider = ? AND installation = ?').run(provider, installationId);
        db.prepare('UPDATE managed_bot_messenger_sends SET after_row = 0 WHERE provider = ? AND installation = ? AND guid IS NULL').run(provider, installationId);
      }
    }
    if (binding !== null) db.prepare('INSERT INTO managed_bot_messenger_bindings (provider, installation, binding) VALUES (?, ?, ?) ON CONFLICT DO UPDATE SET binding = excluded.binding').run(provider, installationId, JSON.stringify(binding));
    addHistory(db, identity, next, version === null ? 'connected' : 'token-replaced', operation, nowMs);
    return { kind: 'saved', messenger: getManagedBotMessenger(identity)!, replayed: false };
  })();
}

function forget(db: SqliteDatabase, { provider, installationId }: ManagedBotMessengerRef): void {
  for (const table of ['bindings', 'chats', 'sends', 'people', 'places', 'roles', 'codes', 'events', 'roots', 'posts']) db.prepare(`DELETE FROM managed_bot_messenger_${table} WHERE provider = ? AND installation = ?`).run(provider, installationId);
}

function change(ref: ManagedBotMessengerRef, version: number, action: string, operation: ManagedBotOperation, nowMs: number, run: (db: SqliteDatabase) => void): ManagedBotMessengerOutcome {
  const db = database();
  return db.transaction((): ManagedBotMessengerOutcome => {
    const conflict = managedBotMessengerConflict(ref, version, operation);
    if (conflict) return conflict;
    run(db);
    db.prepare('UPDATE managed_bot_messengers SET version = version + 1 WHERE provider = ? AND installation = ?').run(ref.provider, ref.installationId);
    addHistory(db, ref, version + 1, action, operation, nowMs);
    return { kind: 'saved', messenger: getManagedBotMessenger(ref)!, replayed: false };
  })();
}

/** Ends the connection. `also` runs in the same transaction: it ends the routes behind it. */
export function endManagedBotMessenger(ref: ManagedBotMessengerRef, version: number, operation: ManagedBotOperation, nowMs: number, also: () => void): ManagedBotMessengerOutcome {
  return change(ref, version, 'disconnected', operation, nowMs, (db) => {
    db.prepare("UPDATE managed_bot_messengers SET state = 'off', health = 'off', owner_id = NULL, owner_label = NULL, cursor = NULL, cursor_at = NULL, receiver = NULL, receiver_until = NULL WHERE provider = ? AND installation = ?").run(ref.provider, ref.installationId);
    forget(db, ref);
    also();
  });
}

/** `also` takes the access of the person away in the same transaction. */
export function removeManagedBotMessengerPerson(ref: ManagedBotMessengerRef, person: string, version: number, operation: ManagedBotOperation, nowMs: number, also: () => void): ManagedBotMessengerOutcome {
  return change(ref, version, 'person-removed', operation, nowMs, (db) => {
    db.prepare('DELETE FROM managed_bot_messenger_people WHERE provider = ? AND installation = ? AND person = ?').run(ref.provider, ref.installationId, person);
    db.prepare('UPDATE managed_bot_messengers SET owner_id = NULL, owner_label = NULL WHERE provider = ? AND installation = ? AND owner_id = ?').run(ref.provider, ref.installationId, person);
    also();
  });
}

// ---- people ----

export function listManagedBotMessengerPeople({ provider, installationId }: ManagedBotMessengerRef): ManagedBotMessengerPerson[] {
  return database().prepare('SELECT person AS id, label FROM managed_bot_messenger_people WHERE provider = ? AND installation = ? ORDER BY label, person').all<ManagedBotMessengerPerson>(provider, installationId);
}

const hashOf = (code: string): string => createHash('sha256').update(code).digest('hex');

/** A new code, which is shown once and stored as its hash. The earlier ones for the owner end, so that only the newest counts. */
export function makeManagedBotMessengerCode({ provider, installationId }: ManagedBotMessengerRef, purpose: 'owner' | 'person', expiresAtMs: number, nowMs: number): string {
  const code = randomBytes(24).toString('base64url');
  const db = database();
  db.transaction(() => {
    db.prepare('DELETE FROM managed_bot_messenger_codes WHERE expires_at <= ? OR (? = purpose AND purpose = ? AND provider = ? AND installation = ?)').run(nowMs, purpose, 'owner', provider, installationId);
    db.prepare('INSERT INTO managed_bot_messenger_codes (hash, provider, installation, purpose, expires_at) VALUES (?, ?, ?, ?, ?)').run(hashOf(code), provider, installationId, purpose, expiresAtMs);
  })();
  return code;
}

/** Whether somebody can send a code now. */
export const hasManagedBotMessengerCode = ({ provider, installationId }: ManagedBotMessengerRef, nowMs: number): boolean =>
  database().prepare('SELECT 1 FROM managed_bot_messenger_codes WHERE provider = ? AND installation = ? AND expires_at > ?').get(provider, installationId, nowMs) !== undefined;

/** Whoever sent the code is that person from now on. Null: it was used, is too old, or is for another bot; nobody hears which. */
export function useManagedBotMessengerCode(ref: ManagedBotMessengerRef, code: string, person: ManagedBotMessengerPerson, nowMs: number): 'owner' | 'person' | 'full' | null {
  const { provider, installationId } = ref;
  const db = database();
  return db.transaction(() => {
    const row = db.prepare('SELECT purpose FROM managed_bot_messenger_codes WHERE hash = ? AND provider = ? AND installation = ? AND expires_at > ?').get<{ purpose: 'owner' | 'person' }>(hashOf(code), provider, installationId, nowMs);
    if (!row || getManagedBotMessenger(ref)?.state !== 'active') return null;
    const people = listManagedBotMessengerPeople(ref);
    if (people.length >= MANAGED_BOT_MESSENGER_PEOPLE_MAX && !people.some(({ id }) => id === person.id)) return 'full';
    db.prepare('DELETE FROM managed_bot_messenger_codes WHERE hash = ?').run(hashOf(code));
    db.prepare('INSERT INTO managed_bot_messenger_people (provider, installation, person, label, linked_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET label = excluded.label').run(provider, installationId, person.id, person.label, nowMs);
    if (row.purpose === 'owner') db.prepare('UPDATE managed_bot_messengers SET owner_id = ?, owner_label = ? WHERE provider = ? AND installation = ?').run(person.id, person.label, provider, installationId);
    return row.purpose;
  })();
}

// ---- places ----

export function listManagedBotMessengerPlaces({ provider, installationId }: ManagedBotMessengerRef): ManagedBotMessengerPerson[] {
  return database().prepare('SELECT place AS id, label FROM managed_bot_messenger_places WHERE provider = ? AND installation = ? ORDER BY label, place').all<ManagedBotMessengerPerson>(provider, installationId);
}

/** Null takes it off the list. The last used ones are kept. */
export function noteManagedBotMessengerPlace({ provider, installationId }: ManagedBotMessengerRef, place: string, label: string | null, nowMs: number): void {
  const db = database();
  if (label === null) return void db.prepare('DELETE FROM managed_bot_messenger_places WHERE provider = ? AND installation = ? AND place = ?').run(provider, installationId, place);
  db.prepare('INSERT INTO managed_bot_messenger_places (provider, installation, place, label, seen_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET label = excluded.label, seen_at = excluded.seen_at').run(provider, installationId, place, label, nowMs);
  db.prepare('DELETE FROM managed_bot_messenger_places WHERE provider = ? AND installation = ? AND place NOT IN (SELECT place FROM managed_bot_messenger_places WHERE provider = ? AND installation = ? ORDER BY seen_at DESC LIMIT ?)').run(provider, installationId, provider, installationId, PLACES_MAX);
}

export function listManagedBotMessengerRoles({ provider, installationId }: ManagedBotMessengerRef): ManagedBotMessengerPerson[] {
  return database().prepare('SELECT role AS id, label FROM managed_bot_messenger_roles WHERE provider = ? AND installation = ? ORDER BY label, role').all<ManagedBotMessengerPerson>(provider, installationId);
}

/** Null takes it off the list. */
export function noteManagedBotMessengerRole({ provider, installationId }: ManagedBotMessengerRef, role: string, label: string | null): void {
  const db = database();
  if (label === null) return void db.prepare('DELETE FROM managed_bot_messenger_roles WHERE provider = ? AND installation = ? AND role = ?').run(provider, installationId, role);
  db.prepare('INSERT INTO managed_bot_messenger_roles (provider, installation, role, label) VALUES (?, ?, ?, ?) ON CONFLICT DO UPDATE SET label = excluded.label').run(provider, installationId, role, label);
}

/** A server of Discord with its channels and roles, as they are now. Null: the bot is not in it any more. The id of a channel begins with the server, and so does the one of a role. */
export function setManagedBotMessengerServer(
  ref: ManagedBotMessengerRef, server: string, now: { readonly label: string; readonly channels: readonly ManagedBotMessengerPerson[]; readonly roles: readonly ManagedBotMessengerPerson[] } | null, nowMs: number,
): void {
  const { provider, installationId } = ref;
  const db = database();
  db.transaction(() => {
    db.prepare("DELETE FROM managed_bot_messenger_places WHERE provider = ? AND installation = ? AND (place = ? OR place LIKE ? || '/%')").run(provider, installationId, server, server);
    db.prepare("DELETE FROM managed_bot_messenger_roles WHERE provider = ? AND installation = ? AND role LIKE 'role:' || ? || ':%'").run(provider, installationId, server);
    if (now === null) return;
    // The server itself is the newest, so that many channels do not push it out.
    for (const { id, label } of now.channels) noteManagedBotMessengerPlace(ref, id, label, nowMs - 1);
    noteManagedBotMessengerPlace(ref, server, now.label, nowMs);
    for (const { id, label } of now.roles) noteManagedBotMessengerRole(ref, id, label);
  })();
}

// ---- receiving ----

/** Makes `receiver` the one that receives until `untilMs`. False: another process does, or the bot is not connected any more. */
export function leaseManagedBotMessenger({ provider, installationId }: ManagedBotMessengerRef, receiver: string, untilMs: number, nowMs: number): boolean {
  return database().prepare("UPDATE managed_bot_messengers SET receiver = ?, receiver_until = ? WHERE provider = ? AND installation = ? AND state = 'active' AND (receiver IS NULL OR receiver = ? OR receiver_until <= ?)")
    .run(receiver, untilMs, provider, installationId, receiver, nowMs).changes === 1;
}

export function releaseManagedBotMessenger({ provider, installationId }: ManagedBotMessengerRef, receiver: string): void {
  database().prepare('UPDATE managed_bot_messengers SET receiver = NULL, receiver_until = NULL WHERE provider = ? AND installation = ? AND receiver = ?').run(provider, installationId, receiver);
}

export function setManagedBotMessengerHealth({ provider, installationId }: ManagedBotMessengerRef, health: ManagedBotMessengerHealth): void {
  database().prepare("UPDATE managed_bot_messengers SET health = ? WHERE provider = ? AND installation = ? AND state = 'active'").run(health, provider, installationId);
}

export function isManagedBotMessengerEventSeen({ provider, installationId }: ManagedBotMessengerRef, event: string): boolean {
  return database().prepare('SELECT 1 FROM managed_bot_messenger_events WHERE provider = ? AND installation = ? AND event = ?').get(provider, installationId, event) !== undefined;
}

/** The event is done with: it counts as seen and the cursor moves, both or neither. Only `receiver` may say so. Without an event only the cursor moves. */
export function finishManagedBotMessengerEvent(
  { provider, installationId }: ManagedBotMessengerRef, receiver: string, { event, cursor, isStale }: { readonly event: string | null; readonly cursor: string; readonly isStale: boolean }, nowMs: number,
): boolean {
  const db = database();
  return db.transaction(() => {
    const moved = db.prepare("UPDATE managed_bot_messengers SET cursor = ?, cursor_at = ?, received_at = COALESCE(?, received_at), skipped = skipped + ? WHERE provider = ? AND installation = ? AND state = 'active' AND receiver = ?")
      .run(cursor, nowMs, event === null ? null : nowMs, isStale ? 1 : 0, provider, installationId, receiver).changes === 1;
    if (moved && event !== null) db.prepare('INSERT INTO managed_bot_messenger_events (provider, installation, event, at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING').run(provider, installationId, event, nowMs);
    return moved;
  })();
}

/** Deletes what nobody needs any more. */
export function sweepManagedBotMessengers(nowMs: number): void {
  const db = database();
  db.prepare('DELETE FROM managed_bot_messenger_events WHERE at < ?').run(nowMs - KEEP_MS);
  db.prepare('DELETE FROM managed_bot_messenger_posts WHERE at < ?').run(nowMs - KEEP_MS);
  db.prepare('DELETE FROM managed_bot_messenger_roots WHERE at < ?').run(nowMs - KEEP_ROOTS_MS);
  db.prepare('DELETE FROM managed_bot_messenger_codes WHERE expires_at <= ?').run(nowMs);
  db.prepare('DELETE FROM managed_bot_messenger_sends WHERE at < ?').run(nowMs - KEEP_ROOTS_MS);
}

// ---- threads of replies ----

export function managedBotMessengerRootOf({ provider, installationId }: ManagedBotMessengerRef, place: string, message: string): string | null {
  return database().prepare('SELECT root FROM managed_bot_messenger_roots WHERE provider = ? AND installation = ? AND place = ? AND message = ?').get<{ root: string }>(provider, installationId, place, message)?.root ?? null;
}

/** The first answer stays: a message does not change its thread. */
export function setManagedBotMessengerRoot({ provider, installationId }: ManagedBotMessengerRef, place: string, message: string, root: string, nowMs: number): void {
  database().prepare('INSERT INTO managed_bot_messenger_roots (provider, installation, place, message, root, at) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT DO NOTHING').run(provider, installationId, place, message, root, nowMs);
}

// ---- posts ----

/**
 * Whether this part may go out now. `done`: it arrived before. `unsure`: an earlier try got no answer, so nobody can say. Otherwise it is stored as on its way.
 */
export function beginManagedBotMessengerPost({ provider, installationId }: ManagedBotMessengerRef, post: string, part: number, parts: number, nowMs: number): 'go' | 'done' | 'unsure' {
  const db = database();
  return db.transaction(() => {
    const before = db.prepare('SELECT state FROM managed_bot_messenger_posts WHERE provider = ? AND installation = ? AND post = ? AND part = ?').get<{ state: string }>(provider, installationId, post, part)?.state;
    if (before === 'posted') return 'done';
    if (before === 'sending') return 'unsure';
    db.prepare("INSERT INTO managed_bot_messenger_posts (provider, installation, post, part, parts, state, at) VALUES (?, ?, ?, ?, ?, 'sending', ?)").run(provider, installationId, post, part, parts, nowMs);
    return 'go';
  })();
}

/** `null`: it surely did not arrive, and can be tried again. */
export function settleManagedBotMessengerPost({ provider, installationId }: ManagedBotMessengerRef, post: string, part: number, state: 'posted' | null): void {
  const db = database();
  const at = [provider, installationId, post, part] as const;
  if (state === null) db.prepare('DELETE FROM managed_bot_messenger_posts WHERE provider = ? AND installation = ? AND post = ? AND part = ?').run(...at);
  else db.prepare('UPDATE managed_bot_messenger_posts SET state = ? WHERE provider = ? AND installation = ? AND post = ? AND part = ?').run(state, ...at);
}
