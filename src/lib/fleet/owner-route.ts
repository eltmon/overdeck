/**
 * The changes at a vendor that somebody asked its one owner for (PAN-8213), in `overdeck.db` (`vendor_write_requests`).
 * This is the only module that writes the table. `owner-log.ts` keeps the chain of each change in the delegation log.
 *
 * A request names the vendor and the account, never an agent. Who asked comes from their credential. The words of the
 * request are input for the owner and approve nothing. `services/managed-bots/write-route.ts` moves a request on.
 *
 * A request belongs to the owner of a moment (`owner`, `boundAtMs`). When the account gets another owner, a request that
 * nobody had begun goes to that one, because the operator chose it. One that was begun ends: a second agent could do the
 * same change twice. `blocked` says why the owner cannot do it now. Then the operator decides, and nobody else gets it.
 */
import { createHash, randomUUID } from 'node:crypto';

import type { ManagedBotPrincipal, VendorOwnerParty, VendorWriteBlock, VendorWriteRequest } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';
import { vendorLabel } from './owner-vendors.js';

/** How long a request stays open, and again after the operator said to wait. */
export const WRITE_REQUEST_MS = 24 * 3_600_000;
/** Open requests of one requester. */
export const WRITE_REQUESTS_MAX = 20;

export interface WriteRequest {
  readonly id: string;
  readonly revision: number;
  /** The stand-in that the requester waits for (`remote-standin.ts`), and its row in the delegation log. */
  readonly workerId: string;
  readonly vendor: string;
  readonly account: string;
  readonly requester: { readonly kind: string; readonly id: string; readonly label: string };
  readonly issueId: string;
  readonly projectKey: string | null;
  readonly intent: string;
  readonly owner: VendorOwnerParty;
  readonly ownerRevision: number;
  /** Since when this owner has it. */
  readonly boundAtMs: number;
  readonly blocked: VendorWriteBlock | null;
  /** The operator said to wait for the owner. */
  readonly waiting: boolean;
  /** The chat with the owner, and the message in it that waits for an answer. */
  readonly chatId: string | null;
  readonly messageId: string | null;
  /** How many messages the owner got, and how many decisions of the operator it knows about. */
  readonly round: number;
  readonly told: number;
  readonly createdAtMs: number;
  readonly untilMs: number;
  readonly over: boolean;
}

interface Row {
  id: string; revision: number; worker_id: string; vendor: string; account: string; requester_kind: string; requester_id: string; requester_label: string;
  issue_id: string; project_key: string | null; intent: string; owner_id: string; owner_name: string; owner_revision: number; bound_at: number; blocked: VendorWriteBlock | null;
  waiting: number; chat_id: string | null; message_id: string | null; round: number; told: number; created_at: number; until_at: number; over: number;
}

const CREATE = [
  'CREATE TABLE IF NOT EXISTS `vendor_write_requests` (`id` text PRIMARY KEY NOT NULL, `revision` integer NOT NULL, `worker_id` text NOT NULL UNIQUE, `fingerprint` text NOT NULL, `vendor` text NOT NULL, `account` text NOT NULL, `requester_kind` text NOT NULL, `requester_id` text NOT NULL, `requester_label` text NOT NULL, `issue_id` text NOT NULL, `project_key` text, `intent` text NOT NULL, `owner_id` text NOT NULL, `owner_name` text NOT NULL, `owner_revision` integer NOT NULL, `bound_at` integer NOT NULL, `blocked` text, `waiting` integer NOT NULL, `chat_id` text, `message_id` text, `round` integer NOT NULL, `told` integer NOT NULL, `created_at` integer NOT NULL, `until_at` integer NOT NULL, `over` integer NOT NULL)',
  // The same request twice is one change.
  'CREATE UNIQUE INDEX IF NOT EXISTS `vendor_write_requests_open` ON `vendor_write_requests` (`fingerprint`) WHERE `over` = 0',
].join(';\n');

const ready = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!ready.has(db)) {
    db.exec(CREATE);
    ready.add(db);
  }
  return db;
}

const fromRow = (row: Row): WriteRequest => ({
  id: row.id, revision: row.revision, workerId: row.worker_id, vendor: row.vendor, account: row.account,
  requester: { kind: row.requester_kind, id: row.requester_id, label: row.requester_label }, issueId: row.issue_id, projectKey: row.project_key, intent: row.intent,
  owner: { id: row.owner_id, name: row.owner_name }, ownerRevision: row.owner_revision, boundAtMs: row.bound_at, blocked: row.blocked, waiting: row.waiting === 1,
  chatId: row.chat_id, messageId: row.message_id, round: row.round, told: row.told, createdAtMs: row.created_at, untilMs: row.until_at, over: row.over === 1,
});

export type NewWriteRequest = Pick<WriteRequest, 'vendor' | 'account' | 'requester' | 'issueId' | 'projectKey' | 'intent' | 'owner' | 'ownerRevision'> & { readonly parentId: string | null };

const fingerprintOf = ({ vendor, account, requester, issueId, intent, parentId }: NewWriteRequest): string =>
  createHash('sha256').update(JSON.stringify([vendor, account, requester.kind, requester.id, parentId, issueId, intent])).digest('hex');

/** The request that is open already for the same change, so that asking twice changes nothing twice. */
export function openWriteLike(request: NewWriteRequest): WriteRequest | null {
  const row = database().prepare('SELECT * FROM vendor_write_requests WHERE fingerprint = ? AND over = 0').get<Row>(fingerprintOf(request));
  return row ? fromRow(row) : null;
}

/** Files a request. `open` is the same one from before; null when the requester has too many. */
export function fileWrite(request: NewWriteRequest, workerId: string, nowMs: number): { kind: 'filed' | 'open'; request: WriteRequest } | null {
  const db = database();
  return db.transaction(() => {
    const open = openWriteLike(request);
    if (open) return { kind: 'open' as const, request: open };
    const { requester, owner } = request;
    const count = db.prepare('SELECT COUNT(*) AS n FROM vendor_write_requests WHERE over = 0 AND requester_kind = ? AND requester_id = ?').get<{ n: number }>(requester.kind, requester.id)!.n;
    if (count >= WRITE_REQUESTS_MAX) return null;
    const id = randomUUID();
    db.prepare(`
      INSERT INTO vendor_write_requests (id, revision, worker_id, fingerprint, vendor, account, requester_kind, requester_id, requester_label, issue_id, project_key, intent,
        owner_id, owner_name, owner_revision, bound_at, waiting, round, told, created_at, until_at, over)
      VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?, 0)
    `).run(id, workerId, fingerprintOf(request), request.vendor, request.account, requester.kind, requester.id, requester.label, request.issueId, request.projectKey, request.intent,
      owner.id, owner.name, request.ownerRevision, nowMs, nowMs, nowMs + WRITE_REQUEST_MS);
    return { kind: 'filed' as const, request: getWrite(id)! };
  })();
}

export function getWrite(id: string): WriteRequest | null {
  const row = database().prepare('SELECT * FROM vendor_write_requests WHERE id = ?').get<Row>(id);
  return row ? fromRow(row) : null;
}

export function writeOfWorker(workerId: string): WriteRequest | null {
  const row = database().prepare('SELECT * FROM vendor_write_requests WHERE worker_id = ?').get<Row>(workerId);
  return row ? fromRow(row) : null;
}

/** Every request that is not over, oldest first. */
export function listOpenWrites(): WriteRequest[] {
  return database().prepare('SELECT * FROM vendor_write_requests WHERE over = 0 ORDER BY created_at, id').all<Row>().map(fromRow);
}

const COLUMNS = {
  ownerRevision: 'owner_revision', boundAtMs: 'bound_at', blocked: 'blocked', waiting: 'waiting', chatId: 'chat_id', messageId: 'message_id', round: 'round', told: 'told', untilMs: 'until_at', over: 'over',
} as const;
export type WriteChange = Partial<Pick<WriteRequest, keyof typeof COLUMNS | 'owner'>>;

/** Changes a request that is still as `request` says. Null when somebody was faster. */
export function changeWrite(request: Pick<WriteRequest, 'id' | 'revision'>, { owner, ...change }: WriteChange): WriteRequest | null {
  const set = (Object.entries(change) as Array<[keyof typeof COLUMNS, string | number | boolean | null]>)
    .map(([field, value]) => [COLUMNS[field], typeof value === 'boolean' ? Number(value) : value] as const);
  if (owner) set.push(['owner_id' as never, owner.id], ['owner_name' as never, owner.name]);
  const { changes } = database().prepare(`UPDATE vendor_write_requests SET ${set.map(([column]) => `${column} = ?, `).join('')}revision = revision + 1 WHERE id = ? AND revision = ? AND over = 0`)
    .run(...set.map(([, value]) => value), request.id, request.revision);
  return changes === 1 ? getWrite(request.id) : null;
}

/** The requests that the operator has to know about, as the operator reads them. */
export function blockedWrites(begun: (request: WriteRequest) => boolean = () => false): VendorWriteRequest[] {
  return listOpenWrites().flatMap((request) => (request.blocked === null ? [] : [{
    id: request.id, revision: request.revision, vendor: request.vendor, label: vendorLabel(request.vendor), account: request.account, requester: request.requester.label,
    issueId: request.issueId, projectKey: request.projectKey, intent: request.intent, owner: request.owner, ownerRevision: request.ownerRevision, blocked: request.blocked,
    waiting: request.waiting, begun: begun(request), requestedAt: new Date(request.createdAtMs).toISOString(), until: new Date(request.untilMs).toISOString(),
  }]));
}

const PREFIX = 'write/';
/** Whom the owner works for, in the grants and jobs of the managed bots. Every request is somebody of its own, so that one ends without the others. */
export const writePrincipal = ({ id, requester }: Pick<WriteRequest, 'id' | 'requester'>): ManagedBotPrincipal => ({ kind: 'agent', id: `${PREFIX}${id}`, label: requester.label });
export const writeOfPrincipal = ({ kind, id }: Pick<ManagedBotPrincipal, 'kind' | 'id'>): WriteRequest | null => (kind === 'agent' && id.startsWith(PREFIX) ? getWrite(id.slice(PREFIX.length)) : null);
