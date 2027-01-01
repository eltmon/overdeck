/**
 * PAN-8197: the apps that the operator connected for the managed bots, in `overdeck.db`. The only module that writes its tables.
 * See docs/managed-bots/apps.md.
 *
 * - `managed_bot_apps`: one connection of one bot for one project. `epoch` grows when the connection reaches more than before (a
 *   label, a calendar, a file): what was allowed on the old epoch does not count on the new one. `cursor` says how far its
 *   events were taken, and moves only after the runs of the rules are stored.
 * - `managed_bot_app_history`: every change with its operation id, so that a repeated one does nothing.
 * - `managed_bot_app_drafts`: the drafts the bot wrote. It can send no other one.
 * - `managed_bot_app_accounts`: to which connection an account of a tool grant belongs (`managed-bot-ability-records.ts`).
 * - `managed_bot_app_triggers`: which connection an event of Composio belongs to.
 *
 * No credential is here (`managed-bot-app-secrets.ts`), and nothing that came from a mail, a calendar or a file.
 */
import { randomBytes } from 'node:crypto';

import type { ManagedBotAppKind, ManagedBotAppLimits, ManagedBotAppState, ManagedBotPrincipal } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { appendManagedBotReceipt, managedBotAuthorityDatabase } from './managed-bot-authority-records.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

export interface ManagedBotAppRecord {
  readonly id: string;
  readonly botId: string;
  readonly projectKey: string;
  readonly kind: ManagedBotAppKind;
  readonly access: string;
  readonly account: string | null;
  readonly state: ManagedBotAppState;
  readonly limits: ManagedBotAppLimits;
  readonly epoch: number;
  readonly version: number;
  /** JSON of the reader of its events. */
  readonly cursor: string | null;
  readonly note: string | null;
  readonly createdAtMs: number;
  readonly connectedAtMs: number | null;
}

export type ManagedBotAppOutcome =
  | { readonly kind: 'saved'; readonly app: ManagedBotAppRecord; readonly replayed: boolean }
  | { readonly kind: 'operation-reused' | 'unknown' | 'exists' }
  | { readonly kind: 'stale'; readonly version: number };

interface Row {
  id: string; bot_id: string; project_key: string; kind: ManagedBotAppKind; access: string; account: string | null; state: ManagedBotAppState; limits: string;
  epoch: number; version: number; cursor: string | null; note: string | null; created_at: number; connected_at: number | null; ended_at: number | null;
}

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_apps` (`id` text PRIMARY KEY NOT NULL, `bot_id` text NOT NULL, `project_key` text NOT NULL, `kind` text NOT NULL, `access` text NOT NULL, `account` text, `state` text NOT NULL, `limits` text NOT NULL, `epoch` integer NOT NULL, `version` integer NOT NULL, `cursor` text, `note` text, `created_at` integer NOT NULL, `connected_at` integer, `ended_at` integer)',
  'CREATE INDEX IF NOT EXISTS `managed_bot_apps_bot` ON `managed_bot_apps` (`bot_id`, `project_key`)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_app_history` (`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `app_id` text NOT NULL, `bot_id` text NOT NULL, `action` text NOT NULL, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, `at` integer NOT NULL, UNIQUE (`bot_id`, `operation_id`))',
  'CREATE TABLE IF NOT EXISTS `managed_bot_app_drafts` (`app_id` text NOT NULL, `draft` text NOT NULL, `at` integer NOT NULL, PRIMARY KEY (`app_id`, `draft`))',
  'CREATE TABLE IF NOT EXISTS `managed_bot_app_triggers` (`trigger` text PRIMARY KEY NOT NULL, `app_id` text NOT NULL, `event` text NOT NULL)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_app_accounts` (`account_id` text PRIMARY KEY NOT NULL, `app_id` text NOT NULL)',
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

const fromRow = (row: Row): ManagedBotAppRecord => ({
  id: row.id, botId: row.bot_id, projectKey: row.project_key, kind: row.kind, access: row.access, account: row.account, state: row.state,
  limits: JSON.parse(row.limits) as ManagedBotAppLimits, epoch: row.epoch, version: row.version, cursor: row.cursor, note: row.note,
  createdAtMs: row.created_at, connectedAtMs: row.connected_at,
});

/** A connection that was not ended. */
export function getManagedBotApp(id: string): ManagedBotAppRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_apps WHERE id = ? AND ended_at IS NULL').get<Row>(id);
  return row ? fromRow(row) : null;
}

/** Oldest first; every connection of this computer without a bot. */
export function listManagedBotApps(botId?: string): ManagedBotAppRecord[] {
  return database().prepare('SELECT * FROM managed_bot_apps WHERE ended_at IS NULL AND (? IS NULL OR bot_id = ?) ORDER BY created_at, rowid').all<Row>(botId ?? null, botId ?? null).map(fromRow);
}

/** What an earlier try with this operation id did. */
function earlier(db: SqliteDatabase, botId: string, operation: ManagedBotOperation): ManagedBotAppOutcome | null {
  const known = db.prepare('SELECT app_id, fingerprint FROM managed_bot_app_history WHERE bot_id = ? AND operation_id = ?').get<{ app_id: string; fingerprint: string }>(botId, operation.id);
  if (!known) return null;
  if (known.fingerprint !== operation.fingerprint) return { kind: 'operation-reused' };
  // Also one that has ended since: a repeated disconnect did what it had to.
  return { kind: 'saved', app: fromRow(db.prepare('SELECT * FROM managed_bot_apps WHERE id = ?').get<Row>(known.app_id)!), replayed: true };
}

function note(db: SqliteDatabase, app: ManagedBotAppRecord, action: string, operation: ManagedBotOperation, by: ManagedBotPrincipal, nowMs: number): void {
  db.prepare('INSERT INTO managed_bot_app_history (app_id, bot_id, action, operation_id, fingerprint, at) VALUES (?, ?, ?, ?, ?, ?)').run(app.id, app.botId, action, operation.id, operation.fingerprint, nowMs);
  appendManagedBotReceipt({ botId: app.botId, kind: 'grant', outcome: action, principal: by, action: `app.${app.kind} ${app.access}`.slice(0, 200) }, nowMs);
}

/** A connection that nobody has signed in to yet. */
export function insertManagedBotApp(app: Pick<ManagedBotAppRecord, 'botId' | 'projectKey' | 'kind' | 'access' | 'limits'>, operation: ManagedBotOperation, by: ManagedBotPrincipal, nowMs: number): ManagedBotAppOutcome {
  const db = database();
  return db.transaction((): ManagedBotAppOutcome => {
    const before = earlier(db, app.botId, operation);
    if (before) return before;
    // Two sign-ins of one Google access are two accounts; a server of this computer and its bot belong together once.
    if (app.kind === 'host' && db.prepare("SELECT 1 FROM managed_bot_apps WHERE bot_id = ? AND project_key = ? AND kind = 'host' AND access = ? AND ended_at IS NULL").get(app.botId, app.projectKey, app.access)) return { kind: 'exists' };
    const id = `mpa_${randomBytes(16).toString('hex')}`;
    db.prepare("INSERT INTO managed_bot_apps (id, bot_id, project_key, kind, access, state, limits, epoch, version, created_at) VALUES (?, ?, ?, ?, ?, 'pending', ?, 1, 1, ?)")
      .run(id, app.botId, app.projectKey, app.kind, app.access, JSON.stringify(app.limits), nowMs);
    const made = getManagedBotApp(id)!;
    note(db, made, 'app-added', operation, by, nowMs);
    return { kind: 'saved', app: made, replayed: false };
  })();
}

export interface ManagedBotAppPatch {
  readonly account?: string;
  readonly state?: ManagedBotAppState;
  readonly limits?: ManagedBotAppLimits;
  /** It reaches more than before. */
  readonly widened?: boolean;
  readonly cursor?: string | null;
  readonly note?: string | null;
  readonly connectedAtMs?: number;
}

function patch(db: SqliteDatabase, app: ManagedBotAppRecord, change: ManagedBotAppPatch, isNewVersion: boolean): ManagedBotAppRecord {
  const next = { ...app, ...Object.fromEntries(Object.entries(change).filter(([, value]) => value !== undefined)) } as ManagedBotAppRecord;
  db.prepare('UPDATE managed_bot_apps SET account = ?, state = ?, limits = ?, epoch = ?, version = ?, cursor = ?, note = ?, connected_at = ? WHERE id = ?')
    .run(next.account, next.state, JSON.stringify(next.limits), app.epoch + (change.widened ? 1 : 0), app.version + (isNewVersion ? 1 : 0), next.cursor, next.note, next.connectedAtMs, app.id);
  return getManagedBotApp(app.id)!;
}

/** A change of a person, on the version that they looked at. */
export function changeManagedBotApp(
  id: string, version: number, action: string, change: ManagedBotAppPatch | 'end', operation: ManagedBotOperation, by: ManagedBotPrincipal, nowMs: number,
): ManagedBotAppOutcome {
  const db = database();
  return db.transaction((): ManagedBotAppOutcome => {
    const row = db.prepare('SELECT * FROM managed_bot_apps WHERE id = ?').get<Row>(id);
    const before = row && earlier(db, row.bot_id, operation);
    if (before) return before;
    if (!row || row.ended_at !== null) return { kind: 'unknown' };
    const app = fromRow(row);
    if (app.version !== version) return { kind: 'stale', version: app.version };
    if (change === 'end') {
      db.prepare('UPDATE managed_bot_apps SET ended_at = ?, version = version + 1 WHERE id = ?').run(nowMs, id);
      db.prepare('DELETE FROM managed_bot_app_drafts WHERE app_id = ?').run(id);
      // Its triggers stay until they are deleted at Composio too. No event finds an ended connection.
    } else patch(db, app, change, true);
    note(db, app, action, operation, by, nowMs);
    return { kind: 'saved', app: fromRow(db.prepare('SELECT * FROM managed_bot_apps WHERE id = ?').get<Row>(id)!), replayed: false };
  })();
}

/** What Overdeck itself found out: a refused sign-in, or how far the events were taken. Null for a connection that has ended. */
export function noteManagedBotApp(id: string, change: Pick<ManagedBotAppPatch, 'state' | 'cursor' | 'note'>): ManagedBotAppRecord | null {
  const db = database();
  return db.transaction(() => {
    const app = getManagedBotApp(id);
    return app && patch(db, app, change, change.state !== undefined && change.state !== app.state);
  })();
}

export function keepManagedBotAppDraft(appId: string, draft: string, nowMs: number): void {
  database().prepare('INSERT OR IGNORE INTO managed_bot_app_drafts (app_id, draft, at) VALUES (?, ?, ?)').run(appId, draft, nowMs);
}

export function isManagedBotAppDraft(appId: string, draft: string): boolean {
  return database().prepare('SELECT 1 FROM managed_bot_app_drafts WHERE app_id = ? AND draft = ?').get(appId, draft) !== undefined;
}

export function setManagedBotAppTriggers(appId: string, triggers: ReadonlyArray<{ readonly trigger: string; readonly event: string }>): void {
  const db = database();
  db.transaction(() => {
    db.prepare('DELETE FROM managed_bot_app_triggers WHERE app_id = ?').run(appId);
    for (const { trigger, event } of triggers) db.prepare('INSERT OR REPLACE INTO managed_bot_app_triggers (trigger, app_id, event) VALUES (?, ?, ?)').run(trigger, appId, event);
  })();
}

export function listManagedBotAppTriggers(appId: string): Array<{ readonly trigger: string; readonly event: string }> {
  return database().prepare('SELECT trigger, event FROM managed_bot_app_triggers WHERE app_id = ? ORDER BY trigger').all<{ trigger: string; event: string }>(appId);
}

/** The connection whose event this is. */
export function managedBotAppOfTrigger(trigger: string): ManagedBotAppRecord | null {
  const row = database().prepare('SELECT app_id FROM managed_bot_app_triggers WHERE trigger = ?').get<{ app_id: string }>(trigger);
  return row ? getManagedBotApp(row.app_id) : null;
}

export function linkManagedBotAppAccount(accountId: string, appId: string): void {
  database().prepare('INSERT OR IGNORE INTO managed_bot_app_accounts (account_id, app_id) VALUES (?, ?)').run(accountId, appId);
}

export function managedBotAppOfAccount(accountId: string): string | null {
  return database().prepare('SELECT app_id FROM managed_bot_app_accounts WHERE account_id = ?').get<{ app_id: string }>(accountId)?.app_id ?? null;
}
