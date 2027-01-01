/**
 * PAN-8198: with whom a managed bot is shared, in `overdeck.db` (`managed_bot_invites`, `managed_bot_members`,
 * `managed_bot_shared_chats`). This is the only module that writes them. See docs/managed-bots/rooms.md.
 *
 * - An invitation names one person, one bot and one computer, ends by itself, and counts once. Of its code only the SHA-256 is here.
 * - A membership stands on a grant (`managed-bot-authority-records.ts`). It never gives more than that: when the grant is gone,
 *   however it went, `liveManagedBotMember` finds nobody. A paused member has no grant until the operator lets them go on.
 * - A shared chat is a side chat that the people of the bot may read. Who reads it is in `managed_bot_chat_members`, as for every
 *   other chat, and whoever comes later reads only what starts after that.
 *
 * Every write is one transaction with the grant and the receipt that belong to it. A change names the revision it was made from.
 */
import { createHash } from 'node:crypto';

import type { ManagedBotGrant, ManagedBotInvite, ManagedBotInvitedRole, ManagedBotMemberStatus, ManagedBotPrincipal, ManagedBotPrincipalKind } from '@overdeck/contracts';
import { MANAGED_BOT_ROLE_GRANTS } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { insertManagedBotGrant, liveManagedBotGrant, managedBotAuthorityDatabase, revokeManagedBotGrant } from './managed-bot-authority-records.js';
import { inManagedBotChatTransaction, inviteToManagedBotChat, removeFromManagedBotChat } from './managed-bot-chat-records.js';
import type { ManagedBotOperation } from './managed-bot-records.js';

type Who = Pick<ManagedBotPrincipal, 'kind' | 'id'>;

export interface ManagedBotMemberRecord {
  readonly id: string;
  readonly botId: string;
  readonly principal: ManagedBotPrincipal;
  readonly role: ManagedBotInvitedRole;
  readonly projects: readonly string[] | null;
  readonly status: ManagedBotMemberStatus;
  readonly revision: number;
}

export type ManagedBotInviteOutcome =
  | { readonly kind: 'made'; readonly invite: ManagedBotInvite; readonly replayed: boolean }
  | { readonly kind: 'operation-reused' | 'has-access' | 'used' };

export type ManagedBotAcceptOutcome =
  | { readonly kind: 'accepted'; readonly member: ManagedBotMemberRecord }
  /** `unknown`: no such code for this person here. They are not told that somebody else has one. */
  | { readonly kind: 'unknown' | 'used' | 'expired' | 'has-access' };

export type ManagedBotMemberChange = { readonly action: 'pause' | 'resume' | 'revoke' } | { readonly action: 'role'; readonly role: ManagedBotInvitedRole };

export type ManagedBotMemberOutcome =
  | { readonly kind: 'changed'; readonly member: ManagedBotMemberRecord; readonly replayed: boolean }
  | { readonly kind: 'unknown' | 'operation-reused' | 'revoked' | 'has-access' }
  | { readonly kind: 'stale'; readonly revision: number };

interface InviteRow {
  id: string; bot_id: string; host_id: string; principal_kind: ManagedBotPrincipalKind; principal_id: string; label: string; role: ManagedBotInvitedRole; projects: string | null;
  fingerprint: string; expires_at: number; used_at: number | null; withdrawn_at: number | null;
}

interface MemberRow {
  id: string; bot_id: string; principal_kind: ManagedBotPrincipalKind; principal_id: string; label: string; role: ManagedBotInvitedRole; projects: string | null;
  grant_id: string; revision: number; paused_at: number | null; revoked_at: number | null; operation_id: string | null; fingerprint: string | null;
}

const PERSON = '`principal_kind` text NOT NULL, `principal_id` text NOT NULL, `label` text NOT NULL, `role` text NOT NULL, `projects` text';
const CREATE_TABLES = [
  `CREATE TABLE IF NOT EXISTS \`managed_bot_invites\` (\`id\` text PRIMARY KEY NOT NULL, \`bot_id\` text NOT NULL, \`host_id\` text NOT NULL, ${PERSON}, \`code_hash\` text NOT NULL UNIQUE, \`operation_id\` text NOT NULL, \`fingerprint\` text NOT NULL, \`created_at\` integer NOT NULL, \`expires_at\` integer NOT NULL, \`used_at\` integer, \`withdrawn_at\` integer, UNIQUE (\`host_id\`, \`bot_id\`, \`operation_id\`))`,
  `CREATE TABLE IF NOT EXISTS \`managed_bot_members\` (\`id\` text PRIMARY KEY NOT NULL, \`bot_id\` text NOT NULL, ${PERSON}, \`grant_id\` text NOT NULL, \`revision\` integer NOT NULL, \`joined_at\` integer NOT NULL, \`paused_at\` integer, \`revoked_at\` integer, \`operation_id\` text, \`fingerprint\` text)`,
  'CREATE UNIQUE INDEX IF NOT EXISTS `managed_bot_members_live` ON `managed_bot_members` (`bot_id`, `principal_kind`, `principal_id`) WHERE `revoked_at` IS NULL',
  'CREATE TABLE IF NOT EXISTS `managed_bot_shared_chats` (`chat_id` text PRIMARY KEY NOT NULL, `bot_id` text NOT NULL)',
  'CREATE INDEX IF NOT EXISTS `managed_bot_shared_chats_bot` ON `managed_bot_shared_chats` (`bot_id`)',
].join(';\n');

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = managedBotAuthorityDatabase();
  if (!tableReady.has(db)) {
    // A query here joins the tables of the chats, which their module makes.
    inManagedBotChatTransaction(() => undefined);
    db.exec(CREATE_TABLES);
    tableReady.add(db);
  }
  return db;
}

const hashOf = (code: string): string => createHash('sha256').update(code).digest('hex');
const principalOf = (row: Pick<MemberRow, 'principal_kind' | 'principal_id' | 'label'>): ManagedBotPrincipal => ({ kind: row.principal_kind, id: row.principal_id, label: row.label });
const projectsOf = (json: string | null): string[] | null => (json === null ? null : JSON.parse(json) as string[]);
const inviteFromRow = (row: InviteRow): ManagedBotInvite =>
  ({ id: row.id, botId: row.bot_id, principal: principalOf(row), role: row.role, projects: projectsOf(row.projects), expiresAt: new Date(row.expires_at).toISOString() });

/** The grant decides. One that the operator took away on another page ends the membership as well. */
function memberFromRow(row: MemberRow, nowMs: number): ManagedBotMemberRecord {
  const principal = principalOf(row);
  const hasGrant = liveManagedBotGrant(row.bot_id, principal, nowMs)?.id === row.grant_id;
  const status = row.revoked_at !== null ? 'revoked' : row.paused_at !== null ? 'paused' : hasGrant ? 'active' : 'revoked';
  return { id: row.id, botId: row.bot_id, principal, role: row.role, projects: projectsOf(row.projects), status, revision: row.revision };
}

const memberRow = (db: SqliteDatabase, botId: string, { kind, id }: Who): MemberRow | undefined =>
  db.prepare('SELECT * FROM managed_bot_members WHERE bot_id = ? AND principal_kind = ? AND principal_id = ? AND revoked_at IS NULL').get<MemberRow>(botId, kind, id);

function grantRole(row: Pick<MemberRow, 'bot_id' | 'principal_kind' | 'principal_id' | 'label' | 'projects'>, role: ManagedBotInvitedRole, grantId: string, nowMs: number): boolean {
  const grant: Pick<ManagedBotGrant, 'id' | 'botId' | 'principal' | 'rights' | 'projects'> = { id: grantId, botId: row.bot_id, principal: principalOf(row), rights: MANAGED_BOT_ROLE_GRANTS[role], projects: projectsOf(row.projects) };
  return insertManagedBotGrant(grant, null, nowMs);
}

/**
 * Keeps an invitation. The same operation again gives the same invitation with the new code, as long as nobody has used it:
 * the answer with the first code may have been lost.
 */
export function insertManagedBotInvite(
  invite: Omit<ManagedBotInvite, 'expiresAt'> & { readonly hostId: string; readonly code: string; readonly expiresAtMs: number }, operation: ManagedBotOperation, nowMs: number,
): ManagedBotInviteOutcome {
  const db = database();
  return db.transaction((): ManagedBotInviteOutcome => {
    const { principal, botId, hostId } = invite;
    const earlier = db.prepare('SELECT * FROM managed_bot_invites WHERE host_id = ? AND bot_id = ? AND operation_id = ?').get<InviteRow>(hostId, botId, operation.id);
    if (earlier) {
      if (earlier.fingerprint !== operation.fingerprint) return { kind: 'operation-reused' };
      if (earlier.used_at !== null || earlier.withdrawn_at !== null) return { kind: 'used' };
      db.prepare('UPDATE managed_bot_invites SET code_hash = ? WHERE id = ?').run(hashOf(invite.code), earlier.id);
      return { kind: 'made', invite: inviteFromRow(earlier), replayed: true };
    }
    const member = memberRow(db, botId, principal);
    if (liveManagedBotGrant(botId, principal, nowMs) || (member && memberFromRow(member, nowMs).status === 'paused')) return { kind: 'has-access' };
    // One open invitation for each person, so that taking it back takes back all of it.
    withdrawInvitesOf(db, botId, principal, nowMs);
    db.prepare(`
      INSERT INTO managed_bot_invites (id, bot_id, host_id, principal_kind, principal_id, label, role, projects, code_hash, operation_id, fingerprint, created_at, expires_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      invite.id, botId, hostId, principal.kind, principal.id, principal.label, invite.role, invite.projects === null ? null : JSON.stringify(invite.projects),
      hashOf(invite.code), operation.id, operation.fingerprint, nowMs, invite.expiresAtMs,
    );
    return { kind: 'made', invite: inviteFromRow(db.prepare('SELECT * FROM managed_bot_invites WHERE id = ?').get<InviteRow>(invite.id)!), replayed: false };
  })();
}

function withdrawInvitesOf(db: SqliteDatabase, botId: string, { kind, id }: Who, nowMs: number): void {
  db.prepare('UPDATE managed_bot_invites SET withdrawn_at = ? WHERE bot_id = ? AND principal_kind = ? AND principal_id = ? AND used_at IS NULL AND withdrawn_at IS NULL').run(nowMs, botId, kind, id);
}

/** False when it was used, taken back or never made. */
export function withdrawManagedBotInvite(id: string, nowMs: number): boolean {
  return database().prepare('UPDATE managed_bot_invites SET withdrawn_at = ? WHERE id = ? AND used_at IS NULL AND withdrawn_at IS NULL').run(nowMs, id).changes === 1;
}

export function listOpenManagedBotInvites(botId: string, nowMs: number): ManagedBotInvite[] {
  return database().prepare('SELECT * FROM managed_bot_invites WHERE bot_id = ? AND used_at IS NULL AND withdrawn_at IS NULL AND expires_at > ? ORDER BY created_at, id').all<InviteRow>(botId, nowMs).map(inviteFromRow);
}

/** Uses a code. It counts for the person it names, at this computer, once. */
export function acceptManagedBotInvite(use: { code: string; principal: ManagedBotPrincipal; hostId: string; memberId: string; grantId: string }, nowMs: number): ManagedBotAcceptOutcome {
  const db = database();
  return db.transaction((): ManagedBotAcceptOutcome => {
    const { kind, id } = use.principal;
    const row = db.prepare('SELECT * FROM managed_bot_invites WHERE code_hash = ? AND host_id = ? AND principal_kind = ? AND principal_id = ?').get<InviteRow>(hashOf(use.code), use.hostId, kind, id);
    if (!row) return { kind: 'unknown' };
    if (row.used_at !== null || row.withdrawn_at !== null) return { kind: 'used' };
    if (row.expires_at <= nowMs) return { kind: 'expired' };
    const before = memberRow(db, row.bot_id, use.principal);
    if (before && memberFromRow(before, nowMs).status === 'paused') return { kind: 'has-access' };
    if (!grantRole(row, row.role, use.grantId, nowMs)) return { kind: 'has-access' };
    db.prepare('UPDATE managed_bot_invites SET used_at = ? WHERE id = ?').run(nowMs, row.id);
    if (before) db.prepare('UPDATE managed_bot_members SET revoked_at = ? WHERE id = ?').run(nowMs, before.id);
    db.prepare('INSERT INTO managed_bot_members (id, bot_id, principal_kind, principal_id, label, role, projects, grant_id, revision, joined_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)')
      .run(use.memberId, row.bot_id, kind, id, row.label, row.role, row.projects, use.grantId, nowMs);
    return { kind: 'accepted', member: getManagedBotMember(use.memberId, nowMs)! };
  })();
}

export function getManagedBotMember(id: string, nowMs: number): ManagedBotMemberRecord | null {
  const row = database().prepare('SELECT * FROM managed_bot_members WHERE id = ?').get<MemberRow>(id);
  return row ? memberFromRow(row, nowMs) : null;
}

/** The membership that counts now: not paused, and with its grant. */
export function liveManagedBotMember(botId: string, who: Who, nowMs: number): ManagedBotMemberRecord | null {
  const row = memberRow(database(), botId, who);
  const member = row ? memberFromRow(row, nowMs) : null;
  return member?.status === 'active' ? member : null;
}

/** The people of a bot, without those who are out. */
export function listManagedBotMembers(botId: string, nowMs: number): ManagedBotMemberRecord[] {
  return database().prepare('SELECT * FROM managed_bot_members WHERE bot_id = ? AND revoked_at IS NULL ORDER BY joined_at, id').all<MemberRow>(botId)
    .map((row) => memberFromRow(row, nowMs)).filter(({ status }) => status !== 'revoked');
}

/** The live memberships of one person. */
export function listManagedBotMembershipsOf({ kind, id }: Who, nowMs: number): ManagedBotMemberRecord[] {
  return database().prepare('SELECT * FROM managed_bot_members WHERE principal_kind = ? AND principal_id = ? AND revoked_at IS NULL ORDER BY joined_at, id').all<MemberRow>(kind, id)
    .map((row) => memberFromRow(row, nowMs)).filter(({ status }) => status === 'active');
}

/** Takes the person out: the grant with its open jobs, the shared work of others, and an invitation that waits. */
function endMember(db: SqliteDatabase, row: MemberRow, nowMs: number): void {
  const principal = principalOf(row);
  revokeManagedBotGrant(row.grant_id, nowMs);
  withdrawInvitesOf(db, row.bot_id, principal, nowMs);
  db.prepare('UPDATE managed_bot_members SET revoked_at = ?, paused_at = NULL WHERE id = ?').run(nowMs, row.id);
  const others = db.prepare('SELECT s.chat_id FROM managed_bot_shared_chats s JOIN managed_bot_chats c ON c.id = s.chat_id WHERE s.bot_id = ? AND NOT (c.owner_kind = ? AND c.owner_id = ?)')
    .all<{ chat_id: string }>(row.bot_id, principal.kind, principal.id);
  for (const { chat_id } of others) removeFromManagedBotChat(chat_id, principal);
}

export function changeManagedBotMember(id: string, revision: number, change: ManagedBotMemberChange, grantId: string, operation: ManagedBotOperation, nowMs: number): ManagedBotMemberOutcome {
  const db = database();
  return db.transaction((): ManagedBotMemberOutcome => {
    const row = db.prepare('SELECT * FROM managed_bot_members WHERE id = ?').get<MemberRow>(id);
    if (!row) return { kind: 'unknown' };
    if (row.operation_id === operation.id) return row.fingerprint === operation.fingerprint ? { kind: 'changed', member: memberFromRow(row, nowMs), replayed: true } : { kind: 'operation-reused' };
    if (row.revision !== revision) return { kind: 'stale', revision: row.revision };
    const { status } = memberFromRow(row, nowMs);
    if (row.revoked_at !== null || (status === 'revoked' && change.action !== 'revoke')) return { kind: 'revoked' };
    switch (change.action) {
      case 'revoke':
        endMember(db, row, nowMs);
        break;
      case 'pause':
        revokeManagedBotGrant(row.grant_id, nowMs);
        db.prepare('UPDATE managed_bot_members SET paused_at = COALESCE(paused_at, ?) WHERE id = ?').run(nowMs, id);
        break;
      case 'resume':
        if (status === 'paused' && !grantRole(row, row.role, grantId, nowMs)) return { kind: 'has-access' };
        if (status === 'paused') db.prepare('UPDATE managed_bot_members SET paused_at = NULL, grant_id = ? WHERE id = ?').run(grantId, id);
        break;
      case 'role':
        // Another role is another grant, and the work under the old one stops.
        if (status === 'active' && row.role !== change.role) {
          revokeManagedBotGrant(row.grant_id, nowMs);
          if (!grantRole(row, change.role, grantId, nowMs)) throw new Error('the grant of a member could not be replaced');
          db.prepare('UPDATE managed_bot_members SET grant_id = ? WHERE id = ?').run(grantId, id);
        }
        db.prepare('UPDATE managed_bot_members SET role = ? WHERE id = ?').run(change.role, id);
        break;
    }
    db.prepare('UPDATE managed_bot_members SET revision = revision + 1, operation_id = ?, fingerprint = ? WHERE id = ?').run(operation.id, operation.fingerprint, id);
    return { kind: 'changed', member: getManagedBotMember(id, nowMs)!, replayed: false };
  })();
}

/** A linked computer is not linked any more: its operator is out everywhere, also when it is linked again. Returns the bots. */
export function endManagedBotMembersOf({ kind, id }: Who, nowMs: number): string[] {
  const db = database();
  return db.transaction(() => {
    db.prepare('UPDATE managed_bot_invites SET withdrawn_at = ? WHERE principal_kind = ? AND principal_id = ? AND used_at IS NULL AND withdrawn_at IS NULL').run(nowMs, kind, id);
    const rows = db.prepare('SELECT * FROM managed_bot_members WHERE principal_kind = ? AND principal_id = ? AND revoked_at IS NULL').all<MemberRow>(kind, id);
    for (const row of rows) endMember(db, row, nowMs);
    return rows.map((row) => row.bot_id);
  })();
}

/** Marks a side chat as shared work, and lets these people read it from its first message. */
export function shareManagedBotChat(chatId: string, botId: string, readers: readonly ManagedBotPrincipal[], nowMs: number): void {
  const db = database();
  db.transaction(() => {
    if (db.prepare('INSERT INTO managed_bot_shared_chats (chat_id, bot_id) VALUES (?, ?) ON CONFLICT (chat_id) DO NOTHING').run(chatId, botId).changes !== 1) return;
    for (const reader of readers) inviteToManagedBotChat(chatId, reader, nowMs);
  })();
}

/** Newest first. */
export function listSharedManagedBotChats(botId: string): string[] {
  return database().prepare('SELECT chat_id FROM managed_bot_shared_chats WHERE bot_id = ? ORDER BY rowid DESC').all<{ chat_id: string }>(botId).map(({ chat_id }) => chat_id);
}
