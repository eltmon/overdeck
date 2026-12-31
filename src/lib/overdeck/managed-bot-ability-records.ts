/**
 * PAN-8189: what the operator let each managed bot use, and what bots asked to be remembered (docs/managed-bots/memory.md).
 *
 * - `managed_bot_accounts`: an MCP server with the credential it had when the operator looked at it. The row holds no
 *   credential, only a hash of the address and the headers, mixed with the random id of the row. With another credential the
 *   server is another account, and what was allowed for the old one does not cover it.
 * - `managed_bot_tool_grants`: one operation of one account, for one bot and one project, with the description the operator
 *   read. A grant never changes; it is only revoked.
 * - `managed_bot_tool_results`: what a call answered, for the bot to read, also when the operator decided later. Kept a day.
 * - `managed_bot_suggestions`: a text a bot wants to remember. Nothing reads it as memory. Accepting it writes a note
 *   (`memory-storage.ts`), and its text is deleted here once somebody has decided.
 *
 * Who may do any of this is decided in `services/managed-bots/memory-abilities.ts`.
 */
import { createHash, randomBytes } from 'node:crypto';

import { MANAGED_BOT_MAX_SUGGESTIONS, type ManagedBotNoteKind, type ManagedBotPrincipal, type ManagedBotPrincipalKind } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { appendManagedBotReceipt, managedBotAuthorityDatabase } from './managed-bot-authority-records.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

/** The action of the broker that calls a connected tool. Its resource is the id of the grant. */
export const MANAGED_BOT_TOOL_CALL = 'tool.call';

const RESULT_KEPT_MS = 86_400_000;

export interface ManagedBotAccountRecord {
  readonly id: string;
  readonly projectKey: string;
  readonly vendor: string;
}

export interface ManagedBotToolGrantRecord {
  readonly id: string;
  readonly botId: string;
  readonly accountId: string;
  readonly projectKey: string;
  readonly vendor: string;
  readonly operation: string;
  readonly description: string;
  readonly inputSchema: Readonly<Record<string, unknown>>;
  /** The hash of what the vendor said about the operation. */
  readonly definition: string;
  readonly asks: boolean;
  readonly createdAtMs: number;
}

export interface ManagedBotSuggestionRecord {
  readonly id: string;
  readonly botId: string;
  readonly kind: ManagedBotNoteKind;
  readonly projectKey: string | null;
  /** Whose private note it would be. */
  readonly reader: Pick<ManagedBotPrincipal, 'kind' | 'id'> | null;
  readonly text: string;
  readonly createdAtMs: number;
}

interface AccountRow { id: string; project_key: string; vendor: string; fingerprint: string }
interface GrantRow {
  id: string; bot_id: string; account_id: string; project_key: string; vendor: string; operation: string;
  description: string; input_schema: string; definition: string; asks: number; created_at: number; fingerprint: string; revoked_at: number | null;
}
interface SuggestionRow {
  id: string; bot_id: string; kind: ManagedBotNoteKind; project_key: string | null; reader_kind: ManagedBotPrincipalKind | null; reader_id: string | null;
  text: string | null; status: string; fingerprint: string; created_at: number;
}

const CREATE_TABLES = [
  'CREATE TABLE IF NOT EXISTS `managed_bot_accounts` (`id` text PRIMARY KEY NOT NULL, `project_key` text NOT NULL, `vendor` text NOT NULL, `fingerprint` text NOT NULL, `created_at` integer NOT NULL)',
  'CREATE INDEX IF NOT EXISTS `managed_bot_accounts_server` ON `managed_bot_accounts` (`project_key`, `vendor`)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_tool_grants` (`id` text PRIMARY KEY NOT NULL, `bot_id` text NOT NULL, `account_id` text NOT NULL, `project_key` text NOT NULL, `vendor` text NOT NULL, `operation` text NOT NULL, `description` text NOT NULL, `input_schema` text NOT NULL, `definition` text NOT NULL, `asks` integer NOT NULL, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, `created_at` integer NOT NULL, `revoked_at` integer, UNIQUE (`bot_id`, `operation_id`))',
  'CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_tool_grants_live` ON `managed_bot_tool_grants` (`bot_id`, `account_id`, `operation`) WHERE `revoked_at` IS NULL',
  'CREATE TABLE IF NOT EXISTS `managed_bot_tool_results` (`effect_id` text PRIMARY KEY NOT NULL, `text` text NOT NULL, `at` integer NOT NULL)',
  'CREATE TABLE IF NOT EXISTS `managed_bot_suggestions` (`id` text PRIMARY KEY NOT NULL, `bot_id` text NOT NULL, `job_id` text NOT NULL, `kind` text NOT NULL, `project_key` text, `reader_kind` text, `reader_id` text, `text` text, `status` text NOT NULL, `operation_id` text NOT NULL, `fingerprint` text NOT NULL, `created_at` integer NOT NULL, UNIQUE (`bot_id`, `operation_id`))',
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

const newId = (prefix: string): string => `${prefix}_${randomBytes(16).toString('hex')}`;
const accountFingerprint = (id: string, access: string): string => createHash('sha256').update(`${id}\n${access}`).digest('hex');

/** The account behind `access` (address and headers of the server), if the operator has seen it. `add` notes it now. */
export function managedBotAccountOf(server: { readonly projectKey: string; readonly vendor: string }, access: string, add?: { readonly nowMs: number }): ManagedBotAccountRecord | null {
  const db = database();
  const { projectKey, vendor } = server;
  const known = (): AccountRow | undefined => db.prepare('SELECT * FROM managed_bot_accounts WHERE project_key = ? AND vendor = ? ORDER BY created_at DESC').all<AccountRow>(projectKey, vendor)
    .find((row) => row.fingerprint === accountFingerprint(row.id, access));
  return db.transaction((): ManagedBotAccountRecord | null => {
    const row = known();
    if (row) return { id: row.id, projectKey, vendor };
    if (!add) return null;
    const id = newId('mba');
    db.prepare('INSERT INTO managed_bot_accounts (id, project_key, vendor, fingerprint, created_at) VALUES (?, ?, ?, ?, ?)').run(id, projectKey, vendor, accountFingerprint(id, access), add.nowMs);
    return { id, projectKey, vendor };
  })();
}

const grantFromRow = (row: GrantRow): ManagedBotToolGrantRecord => ({
  id: row.id, botId: row.bot_id, accountId: row.account_id, projectKey: row.project_key, vendor: row.vendor, operation: row.operation, description: row.description,
  inputSchema: JSON.parse(row.input_schema) as Record<string, unknown>, definition: row.definition, asks: row.asks === 1, createdAtMs: row.created_at,
});

/** A grant that counts now, or null. */
export function getManagedBotToolGrant(id: string): ManagedBotToolGrantRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_tool_grants WHERE id = ? AND revoked_at IS NULL').get<GrantRow>(id);
  return row ? grantFromRow(row) : null;
}

/** The same for a step that is over: what was allowed then, also when it is revoked. */
export function managedBotToolOfGrant(id: string): Pick<ManagedBotToolGrantRecord, 'vendor' | 'operation' | 'accountId'> | null {
  const row = database().prepare('SELECT * FROM managed_bot_tool_grants WHERE id = ?').get<GrantRow>(id);
  return row ? grantFromRow(row) : null;
}

export function listManagedBotToolGrants(botId: string): ManagedBotToolGrantRecord[] {
  return database().prepare('SELECT * FROM managed_bot_tool_grants WHERE bot_id = ? AND revoked_at IS NULL ORDER BY project_key, vendor, operation').all<GrantRow>(botId).map(grantFromRow);
}

/** The exact scope of a grant, for its receipt. */
const scopeOf = (grant: Pick<ManagedBotToolGrantRecord, 'accountId' | 'operation'>): string => `${MANAGED_BOT_TOOL_CALL} ${grant.accountId} ${grant.operation}`.slice(0, 200);

export function insertManagedBotToolGrant(
  grant: Omit<ManagedBotToolGrantRecord, 'id' | 'createdAtMs'>, operation: ManagedBotOperation, by: ManagedBotPrincipal, nowMs: number,
): { kind: 'saved'; grant: ManagedBotToolGrantRecord; replayed: boolean } | { kind: 'operation-reused' | 'exists' } {
  const db = database();
  return db.transaction((): ReturnType<typeof insertManagedBotToolGrant> => {
    const earlier = db.prepare('SELECT * FROM managed_bot_tool_grants WHERE bot_id = ? AND operation_id = ?').get<GrantRow>(grant.botId, operation.id);
    if (earlier) return earlier.fingerprint === operation.fingerprint ? { kind: 'saved', grant: grantFromRow(earlier), replayed: true } : { kind: 'operation-reused' };
    if (db.prepare('SELECT 1 FROM managed_bot_tool_grants WHERE bot_id = ? AND account_id = ? AND operation = ? AND revoked_at IS NULL').get(grant.botId, grant.accountId, grant.operation)) return { kind: 'exists' };
    const id = newId('mbt');
    db.prepare(`
      INSERT INTO managed_bot_tool_grants (id, bot_id, account_id, project_key, vendor, operation, description, input_schema, definition, asks, operation_id, fingerprint, created_at, revoked_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    `).run(id, grant.botId, grant.accountId, grant.projectKey, grant.vendor, grant.operation, grant.description, JSON.stringify(grant.inputSchema), grant.definition, grant.asks ? 1 : 0, operation.id, operation.fingerprint, nowMs);
    appendManagedBotReceipt({ botId: grant.botId, kind: 'grant', outcome: 'granted', principal: by, action: scopeOf(grant) }, nowMs);
    return { kind: 'saved', grant: getManagedBotToolGrant(id)!, replayed: false };
  })();
}

/** Null when it was revoked before, or never existed. */
export function revokeManagedBotToolGrant(id: string, by: ManagedBotPrincipal, nowMs: number): ManagedBotToolGrantRecord | null {
  const db = database();
  return db.transaction((): ManagedBotToolGrantRecord | null => {
    const grant = getManagedBotToolGrant(id);
    if (!grant) return null;
    db.prepare('UPDATE managed_bot_tool_grants SET revoked_at = ? WHERE id = ?').run(nowMs, id);
    appendManagedBotReceipt({ botId: grant.botId, kind: 'grant', outcome: 'revoked', principal: by, action: scopeOf(grant) }, nowMs);
    return grant;
  })();
}

export function keepManagedBotToolResult(effectId: string, text: string, nowMs: number): void {
  const db = database();
  db.prepare('DELETE FROM managed_bot_tool_results WHERE at < ?').run(nowMs - RESULT_KEPT_MS);
  db.prepare('INSERT INTO managed_bot_tool_results (effect_id, text, at) VALUES (?, ?, ?) ON CONFLICT (effect_id) DO UPDATE SET text = excluded.text, at = excluded.at').run(effectId, text, nowMs);
}

export function managedBotToolResult(effectId: string, nowMs: number): string | null {
  return database().prepare('SELECT text FROM managed_bot_tool_results WHERE effect_id = ? AND at >= ?').get<{ text: string }>(effectId, nowMs - RESULT_KEPT_MS)?.text ?? null;
}

const suggestionFromRow = (row: SuggestionRow): ManagedBotSuggestionRecord => ({
  id: row.id, botId: row.bot_id, kind: row.kind, projectKey: row.project_key,
  reader: row.reader_kind === null || row.reader_id === null ? null : { kind: row.reader_kind, id: row.reader_id }, text: row.text ?? '', createdAtMs: row.created_at,
});

export function insertManagedBotSuggestion(
  suggestion: Omit<ManagedBotSuggestionRecord, 'id' | 'createdAtMs'> & { readonly jobId: string }, operation: ManagedBotOperation, nowMs: number,
): 'saved' | 'operation-reused' | 'too-many' {
  const db = database();
  return db.transaction(() => {
    const earlier = db.prepare('SELECT fingerprint FROM managed_bot_suggestions WHERE bot_id = ? AND operation_id = ?').get<{ fingerprint: string }>(suggestion.botId, operation.id);
    if (earlier) return earlier.fingerprint === operation.fingerprint ? 'saved' : 'operation-reused';
    if (listManagedBotSuggestions(suggestion.botId).length >= MANAGED_BOT_MAX_SUGGESTIONS) return 'too-many';
    db.prepare(`
      INSERT INTO managed_bot_suggestions (id, bot_id, job_id, kind, project_key, reader_kind, reader_id, text, status, operation_id, fingerprint, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'waiting', ?, ?, ?)
    `).run(newId('mbs'), suggestion.botId, suggestion.jobId, suggestion.kind, suggestion.projectKey, suggestion.reader?.kind ?? null, suggestion.reader?.id ?? null, suggestion.text, operation.id, operation.fingerprint, nowMs);
    return 'saved';
  })();
}

export function getManagedBotSuggestion(id: string): ManagedBotSuggestionRecord | null {
  const row = database().prepare("SELECT * FROM managed_bot_suggestions WHERE id = ? AND status = 'waiting'").get<SuggestionRow>(id);
  return row ? suggestionFromRow(row) : null;
}

/** What waits for a decision, oldest first. */
export function listManagedBotSuggestions(botId: string): ManagedBotSuggestionRecord[] {
  return database().prepare("SELECT * FROM managed_bot_suggestions WHERE bot_id = ? AND status = 'waiting' ORDER BY created_at, id").all<SuggestionRow>(botId).map(suggestionFromRow);
}

/** Ends it. Its text goes: what was accepted is a note now. */
export function closeManagedBotSuggestion(id: string, status: 'accepted' | 'rejected'): boolean {
  return database().prepare("UPDATE managed_bot_suggestions SET status = ?, text = NULL WHERE id = ? AND status = 'waiting'").run(status, id).changes === 1;
}
