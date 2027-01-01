/**
 * Who may write at a vendor (PAN-8213), in `overdeck.db` (`vendor_owners`, `vendor_credentials`, `vendor_credential_parts`, `vendor_writes`,
 * `vendor_owner_history`). This is the only module that writes them.
 *
 * One account at one vendor has at most one owner: the primary key says so, whichever project asks. A credential belongs to
 * one account, so two projects with the same key cannot give the account two names and two owners.
 *
 * Only the operator in person assigns, transfers and releases. The owner is a managed bot of this computer, because only
 * that has a boundary without a shell and a decision of the operator about each step (PAN-8187). Everybody's role `worker`
 * is no single agent, and an external agent or another computer would need the credential itself.
 *
 * `write:<vendor>` is derived from here (`writeTags`) and is stored nowhere. Being the owner is no approval: each write
 * still needs its own yes.
 *
 * A write runs between `startWrite` and `endWrite`. A transfer raises the revision, so every grant of before is void at
 * once and nobody has the tag. The next owner becomes active when the writes that run have ended, or after `WRITE_MAX_MS`,
 * which is longer than a call can take, when a dashboard stopped in the middle of one. A release does the same without a
 * next owner. The row stays, so a revision never comes back.
 *
 * No credential is kept here, only a salted digest of it. No answer and no history holds the digest.
 */
import { randomBytes, randomUUID } from 'node:crypto';

import type { VendorAccess, VendorOwnerParty, VendorOwnership, VendorOwnerState } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from '../overdeck/infra.js';
import { findSecretMatches } from '../secret-redaction.js';
import { canonicalVendor, credentialDigests, vendorLabel } from './owner-vendors.js';
import type { TagEditor, TargetCandidate } from './tags-catalog.js';

/** After this a write that nobody ended counts as over. */
export const WRITE_MAX_MS = 10 * 60_000;
const ACCOUNT = /^[a-z0-9][a-z0-9._/-]{0,99}$/;

export type OwnerErrorCode =
  | 'not-allowed' | 'invalid-vendor' | 'invalid-account' | 'invalid-credential' | 'not-an-owner' | 'already-owned' | 'credential-taken' | 'stale-revision' | 'no-owner'
  /** For a request: the vendor has several accounts here, or the owner had begun. */
  | 'which-account' | 'begun'
  /** For a write: the grant is of before a change, or the account changes hands now. */
  | 'stale-grant' | 'draining';

/** A refusal whose text is safe to show. */
export class OwnerError extends Error {
  constructor(readonly code: OwnerErrorCode, message: string, /** For `stale-revision` and `already-owned`: the revision of now. */ readonly revision?: number) {
    super(message);
    this.name = 'OwnerError';
  }
}

/** A connected server whose credential belongs to the account. */
export interface AccountCredential {
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  /** `read` only when the vendor itself refuses every write with it. */
  readonly access: VendorAccess;
}

export interface OwnerRequest {
  readonly vendor: unknown;
  readonly account: unknown;
  /** The revision that the operator saw; 0 for an account that nobody had. */
  readonly revision: unknown;
}

/** Good for writes of one owner until the next change of the account. It is no approval. */
export interface WriteGrant {
  readonly vendor: string;
  readonly account: string;
  readonly ownerId: string;
  readonly revision: number;
}

interface OwnerRow {
  vendor: string;
  account: string;
  owner_id: string | null;
  owner_name: string | null;
  next_id: string | null;
  next_name: string | null;
  state: VendorOwnerState;
  revision: number;
  grants_from: number;
  changed_at: number;
}

const CREATE = [
  'CREATE TABLE IF NOT EXISTS `vendor_owners` (`vendor` text NOT NULL, `account` text NOT NULL, `owner_id` text, `owner_name` text, `next_id` text, `next_name` text, `state` text NOT NULL, `revision` integer NOT NULL, `grants_from` integer NOT NULL, `changed_at` integer NOT NULL, PRIMARY KEY (`vendor`, `account`))',
  'CREATE TABLE IF NOT EXISTS `vendor_credentials` (`digest` text PRIMARY KEY NOT NULL, `vendor` text NOT NULL, `account` text NOT NULL, `access` text NOT NULL)',
  // Each single key of a credential that can write, for a server that sends only a part of it.
  'CREATE TABLE IF NOT EXISTS `vendor_credential_parts` (`digest` text NOT NULL, `vendor` text NOT NULL, `account` text NOT NULL, PRIMARY KEY(`digest`, `vendor`, `account`))',
  'CREATE TABLE IF NOT EXISTS `vendor_credential_salt` (`id` integer PRIMARY KEY CHECK (`id` = 1), `salt` text NOT NULL)',
  'CREATE TABLE IF NOT EXISTS `vendor_writes` (`id` text PRIMARY KEY NOT NULL, `vendor` text NOT NULL, `account` text NOT NULL, `started_at` integer NOT NULL)',
  'CREATE TABLE IF NOT EXISTS `vendor_owner_history` (`seq` integer PRIMARY KEY AUTOINCREMENT NOT NULL, `at` integer NOT NULL, `vendor` text NOT NULL, `account` text NOT NULL, `revision` integer NOT NULL, `event` text NOT NULL, `owner_id` text, `author` text NOT NULL)',
  "CREATE TRIGGER IF NOT EXISTS `vendor_owner_history_no_update` BEFORE UPDATE ON `vendor_owner_history` BEGIN SELECT RAISE(ABORT, 'vendor_owner_history is append-only'); END",
  "CREATE TRIGGER IF NOT EXISTS `vendor_owner_history_no_delete` BEFORE DELETE ON `vendor_owner_history` BEGIN SELECT RAISE(ABORT, 'vendor_owner_history is append-only'); END",
].join(';\n');

const ready = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!ready.has(db)) {
    db.exec(CREATE);
    db.prepare('INSERT OR IGNORE INTO vendor_credential_salt (id, salt) VALUES (1, ?)').run(randomBytes(32).toString('hex'));
    ready.add(db);
  }
  return db;
}

const digestsOf = (db: SqliteDatabase, server: Pick<AccountCredential, 'url' | 'headers'>): ReturnType<typeof credentialDigests> =>
  credentialDigests(server, db.prepare('SELECT salt FROM vendor_credential_salt WHERE id = 1').get<{ salt: string }>()!.salt);

function note(db: SqliteDatabase, row: Pick<OwnerRow, 'vendor' | 'account' | 'revision'>, event: 'assigned' | 'transfer' | 'release' | 'active' | 'released', ownerId: string | null, author: string, nowMs: number): void {
  db.prepare('INSERT INTO vendor_owner_history (at, vendor, account, revision, event, owner_id, author) VALUES (?, ?, ?, ?, ?, ?, ?)').run(nowMs, row.vendor, row.account, row.revision, event, ownerId, author);
}

function forget(db: SqliteDatabase, { vendor, account }: { vendor: string; account: string }): void {
  for (const table of ['vendor_credentials', 'vendor_credential_parts']) db.prepare(`DELETE FROM ${table} WHERE vendor = ? AND account = ?`).run(vendor, account);
}

/** Hands an account on once nothing of the old owner runs any more. */
function settle(db: SqliteDatabase, nowMs: number): void {
  const draining = (): OwnerRow[] => db.prepare(`
    SELECT * FROM vendor_owners o WHERE state = 'draining'
      AND NOT EXISTS (SELECT 1 FROM vendor_writes w WHERE w.vendor = o.vendor AND w.account = o.account AND w.started_at > ?)
  `).all<OwnerRow>(nowMs - WRITE_MAX_MS);
  // Most reads find nothing, and then they take no write lock.
  if (draining().length === 0) return;
  db.transaction(() => {
    for (const row of draining()) {
      const state: VendorOwnerState = row.next_id === null ? 'free' : 'active';
      db.prepare('UPDATE vendor_owners SET owner_id = next_id, owner_name = next_name, next_id = NULL, next_name = NULL, state = ?, grants_from = ?, changed_at = ? WHERE vendor = ? AND account = ?')
        .run(state, nowMs, nowMs, row.vendor, row.account);
      db.prepare('DELETE FROM vendor_writes WHERE vendor = ? AND account = ?').run(row.vendor, row.account);
      if (row.next_id === null) forget(db, row);
      note(db, row, row.next_id === null ? 'released' : 'active', row.next_id, 'overdeck', nowMs);
    }
  })();
}

function settled(nowMs: number): SqliteDatabase {
  const db = database();
  settle(db, nowMs);
  return db;
}

const rowOf = (db: SqliteDatabase, vendor: string, account: string): OwnerRow | undefined =>
  db.prepare('SELECT * FROM vendor_owners WHERE vendor = ? AND account = ?').get<OwnerRow>(vendor, account);

const party = (id: string | null, name: string | null): VendorOwnerParty | null => (id === null ? null : { id, name: name ?? id });

function viewOf(db: SqliteDatabase, row: OwnerRow): VendorOwnership {
  const credentials = db.prepare('SELECT access, COUNT(*) AS n FROM vendor_credentials WHERE vendor = ? AND account = ? GROUP BY access').all<{ access: VendorAccess; n: number }>(row.vendor, row.account);
  const count = (access: VendorAccess): number => credentials.find((entry) => entry.access === access)?.n ?? 0;
  return {
    vendor: row.vendor, label: vendorLabel(row.vendor), account: row.account, state: row.state, revision: row.revision,
    owner: party(row.owner_id, row.owner_name), next: party(row.next_id, row.next_name),
    writeKeys: count('write'), readKeys: count('read'), changedAt: new Date(row.changed_at).toISOString(),
  };
}

function requireOperator(editor: TagEditor | null): asserts editor is TagEditor {
  if (!editor?.administers) throw new OwnerError('not-allowed', 'Only the operator can say who writes at a vendor, from their own sign-in.');
}

function keyOf({ vendor: rawVendor, account: rawAccount }: Pick<OwnerRequest, 'vendor' | 'account'>): { vendor: string; account: string } {
  const vendor = canonicalVendor(rawVendor);
  if (vendor === null) throw new OwnerError('invalid-vendor', 'Name the vendor, for example github, or give its address.');
  const account = typeof rawAccount === 'string' ? rawAccount.normalize('NFKC').trim().toLowerCase().replace(/^@/, '') : '';
  if (!ACCOUNT.test(account) || findSecretMatches(String(rawAccount)).length > 0) {
    throw new OwnerError('invalid-account', 'Name the account or organization at the vendor, for example acme. Never enter a key here.');
  }
  return { vendor, account };
}

function requireOwner(editor: TagEditor, target: TargetCandidate): VendorOwnerParty {
  if (target.ownerId !== `operator:${editor.id}`) throw new OwnerError('not-allowed', 'You do not own this agent.');
  if (target.kind === 'role') throw new OwnerError('not-an-owner', 'Every agent can have this role, so it is no single owner. Choose a managed bot.');
  if (target.kind === 'a2a') throw new OwnerError('not-an-owner', 'An external agent works outside your approvals, so it cannot own a vendor. Choose a managed bot.');
  if (target.hostId !== editor.id) throw new OwnerError('not-an-owner', 'This bot runs on another computer, and the key never leaves this one. Choose a bot of this computer.');
  return { id: target.id, name: target.name };
}

function requireRevision(row: OwnerRow | undefined, revision: unknown): void {
  const now = row?.revision ?? 0;
  if (revision !== now) throw new OwnerError('stale-revision', 'Somebody changed this account since you opened it. Look at it again.', now);
}

/** Replaces the credentials of an account. The same key cannot be in two accounts, and not for reading and writing at once. */
function keep(db: SqliteDatabase, { vendor, account }: { vendor: string; account: string }, credentials: readonly AccountCredential[]): void {
  forget(db, { vendor, account });
  const access = new Map<string, VendorAccess>();
  for (const credential of credentials) {
    const digest = digestsOf(db, credential).all;
    if (digest === null) throw new OwnerError('invalid-credential', 'This server has no key, so it belongs to no account.');
    if ((access.get(digest) ?? credential.access) !== credential.access) throw new OwnerError('invalid-credential', 'This is one key twice. It can write, so it is no read-only key.');
    access.set(digest, credential.access);
  }
  for (const [digest, kind] of access) {
    const taken = db.prepare('SELECT vendor, account FROM vendor_credentials WHERE digest = ?').get<{ vendor: string; account: string }>(digest);
    if (taken) throw new OwnerError('credential-taken', `This key belongs to ${taken.account} at ${vendorLabel(taken.vendor)} already, which another project can use too. One account has one owner.`);
    db.prepare('INSERT INTO vendor_credentials (digest, vendor, account, access) VALUES (?, ?, ?, ?)').run(digest, vendor, account, kind);
  }
  const parts = (kind: VendorAccess): string[] => credentials.filter((credential) => credential.access === kind).flatMap((credential) => digestsOf(db, credential).each);
  // What a server sends beside a key that only reads, such as the key of a proxy, cannot write alone.
  const harmless = new Set(parts('read'));
  for (const digest of new Set(parts('write'))) {
    if (!harmless.has(digest)) db.prepare('INSERT INTO vendor_credential_parts (digest, vendor, account) VALUES (?, ?, ?)').run(digest, vendor, account);
  }
}

/**
 * Makes `target` the only writer of an account that nobody has, or changes the keys of one that it has. Of two at the same
 * time one wins. `credentials` left out keeps those that are there.
 */
export function assignOwner(editor: TagEditor | null, request: OwnerRequest, target: TargetCandidate, credentials?: readonly AccountCredential[], nowMs: number = Date.now()): VendorOwnership {
  requireOperator(editor);
  const key = keyOf(request);
  const owner = requireOwner(editor, target);
  const db = settled(nowMs);
  return db.transaction((): VendorOwnership => {
    const row = rowOf(db, key.vendor, key.account);
    if (row && row.state !== 'free' && (row.state === 'draining' || row.owner_id !== owner.id)) {
      throw new OwnerError('already-owned', row.state === 'draining'
        ? `${key.account} at ${vendorLabel(key.vendor)} changes hands now. Wait until the writes that run have ended.`
        : `${row.owner_name} writes at ${vendorLabel(key.vendor)} for ${key.account} already, for every project. Transfer it instead.`, row.revision);
    }
    // Nobody sees an account without an owner, so a new one starts at 0 also when it had one before.
    if (row?.state !== 'free' || request.revision !== 0) requireRevision(row, request.revision);
    const revision = (row?.revision ?? 0) + 1;
    // What the operator allowed the first owner before this stays. Later owners start without anything of before.
    db.prepare(`
      INSERT INTO vendor_owners (vendor, account, owner_id, owner_name, state, revision, grants_from, changed_at) VALUES (?, ?, ?, ?, 'active', ?, 0, ?)
      ON CONFLICT (vendor, account) DO UPDATE SET owner_id = excluded.owner_id, owner_name = excluded.owner_name, state = 'active', revision = excluded.revision, changed_at = excluded.changed_at,
        grants_from = CASE vendor_owners.state WHEN 'free' THEN excluded.changed_at ELSE vendor_owners.grants_from END
    `).run(key.vendor, key.account, owner.id, owner.name, revision, nowMs);
    if (credentials) keep(db, key, credentials);
    note(db, { ...key, revision }, 'assigned', owner.id, editor.label, nowMs);
    return viewOf(db, rowOf(db, key.vendor, key.account)!);
  })();
}

/** Voids what the owner has now. `next` takes over, or nobody, once the writes that run have ended. */
function handOn(editor: TagEditor, request: OwnerRequest, next: VendorOwnerParty | null, nowMs: number): VendorOwnership {
  const key = keyOf(request);
  const db = settled(nowMs);
  db.transaction(() => {
    const row = rowOf(db, key.vendor, key.account);
    if (!row || row.state === 'free') throw new OwnerError('no-owner', `Nobody owns ${key.account} at ${vendorLabel(key.vendor)}.`);
    requireRevision(row, request.revision);
    if (next !== null && row.state === 'active' && row.owner_id === next.id) throw new OwnerError('already-owned', `${next.name} is the owner already.`, row.revision);
    const revision = row.revision + 1;
    db.prepare("UPDATE vendor_owners SET state = 'draining', next_id = ?, next_name = ?, revision = ?, changed_at = ? WHERE vendor = ? AND account = ?")
      .run(next?.id ?? null, next?.name ?? null, revision, nowMs, key.vendor, key.account);
    note(db, { ...key, revision }, next === null ? 'release' : 'transfer', next?.id ?? null, editor.label, nowMs);
  })();
  settle(db, nowMs);
  return viewOf(db, rowOf(db, key.vendor, key.account)!);
}

export function transferOwner(editor: TagEditor | null, request: OwnerRequest, target: TargetCandidate, nowMs: number = Date.now()): VendorOwnership {
  requireOperator(editor);
  return handOn(editor, request, requireOwner(editor, target), nowMs);
}

/** Ends the rule for an account. Its vendor is then as it was before anybody was assigned. */
export function releaseOwner(editor: TagEditor | null, request: OwnerRequest, nowMs: number = Date.now()): VendorOwnership {
  requireOperator(editor);
  return handOn(editor, request, null, nowMs);
}

/** The accounts that have an owner, or get another one now. */
export function listOwnerships(nowMs: number = Date.now()): VendorOwnership[] {
  const db = settled(nowMs);
  return db.prepare("SELECT * FROM vendor_owners WHERE state <> 'free' ORDER BY vendor, account").all<OwnerRow>().map((row) => viewOf(db, row));
}

/** The account that a change is meant for. Without a name it is the only one that the vendor has here; of several none is chosen. */
export function ownershipFor(rawVendor: unknown, rawAccount: unknown, nowMs: number = Date.now()): VendorOwnership {
  const vendor = canonicalVendor(rawVendor);
  if (vendor === null) throw new OwnerError('invalid-vendor', 'Name the vendor, for example write:github.');
  const owned = listOwnerships(nowMs).filter((ownership) => ownership.vendor === vendor);
  const named = rawAccount === undefined || rawAccount === null ? null : keyOf({ vendor, account: rawAccount }).account;
  const found = named === null ? owned : owned.filter(({ account }) => account === named);
  if (found.length === 1) return found[0]!;
  if (found.length > 1) throw new OwnerError('which-account', `${vendorLabel(vendor)} has several accounts here: ${found.map(({ account }) => account).join(', ')}. Say in account which one the change is for.`);
  throw new OwnerError('no-owner', `No agent is the one writer at ${vendorLabel(vendor)}${named === null ? '' : ` for ${named}`}, so there is nobody to ask. The operator can choose one on the Agents page under Capabilities.`);
}

/** `write:<vendor>` for each agent that owns an account there now. This is the only source of these tags. */
export function writeTags(nowMs: number = Date.now()): ReadonlyMap<string, readonly string[]> {
  const tags = new Map<string, string[]>();
  for (const { state, owner, vendor } of listOwnerships(nowMs)) {
    if (state !== 'active' || owner === null) continue;
    const own = tags.get(owner.id) ?? [];
    if (!own.includes(`write:${vendor}`)) tags.set(owner.id, [...own, `write:${vendor}`]);
  }
  return tags;
}

/**
 * The account that a connected server signs in to, and what its key can do there. Null for a key that no account has. A key
 * that can write counts also beside another one, as a proxy sends them. One that can only read does not: the other may write.
 */
export function accountOfServer(server: Pick<AccountCredential, 'url' | 'headers'>, nowMs: number = Date.now()): { vendor: string; account: string; access: VendorAccess } | null {
  const db = settled(nowMs);
  const { all, each } = digestsOf(db, server);
  const find = db.prepare('SELECT vendor, account, access FROM vendor_credentials WHERE digest = ?');
  const accountFor = (digest: string) => find.get<{ vendor: string; account: string; access: VendorAccess }>(digest);
  return (all !== null && accountFor(all)) || each.map(accountFor).find((found) => found?.access === 'write') || null;
}

/** The accounts of which a server sends a part of a credential that can write, such as one of two headers. */
export function accountsWithPartOf(server: Pick<AccountCredential, 'url' | 'headers'>, nowMs: number = Date.now()): Array<{ vendor: string; account: string }> {
  const db = settled(nowMs);
  const find = db.prepare('SELECT vendor, account FROM vendor_credential_parts WHERE digest = ?');
  const found = digestsOf(db, server).each.flatMap((digest) => find.all<{ vendor: string; account: string }>(digest));
  return [...new Map(found.map((entry) => [`${entry.vendor}/${entry.account}`, entry])).values()];
}

/** What `ownerId` can start writes with at an account, or why it cannot. */
export function writeGrantFor(ownerId: string, { vendor, account }: { readonly vendor: string; readonly account: string }, nowMs: number = Date.now()): WriteGrant {
  const row = rowOf(settled(nowMs), vendor, account);
  if (row?.state === 'draining') throw new OwnerError('draining', `${account} at ${vendorLabel(vendor)} changes hands now, so nobody writes there.`);
  if (row?.state !== 'active' || row.owner_id !== ownerId) throw new OwnerError('not-an-owner', `Another agent writes at ${vendorLabel(vendor)} for ${account}.`);
  return { vendor, account, ownerId, revision: row.revision };
}

/** From when on a permission for a tool of this account counts. What the operator allowed before a transfer is void. */
export function grantsCountFrom({ vendor, account }: { readonly vendor: string; readonly account: string }, nowMs: number = Date.now()): number {
  return rowOf(settled(nowMs), vendor, account)?.grants_from ?? 0;
}

/** Takes the account for one write. Refuses a grant of before the last change, in the same transaction. Call `endWrite` in every case. */
export function startWrite(grant: WriteGrant, nowMs: number = Date.now()): string {
  const db = settled(nowMs);
  return db.transaction((): string => {
    const now = writeGrantFor(grant.ownerId, grant, nowMs);
    if (now.revision !== grant.revision) throw new OwnerError('stale-grant', 'The owner of this account was changed since this write was allowed. It needs a new decision.');
    const id = randomUUID();
    db.prepare('INSERT INTO vendor_writes (id, vendor, account, started_at) VALUES (?, ?, ?, ?)').run(id, grant.vendor, grant.account, nowMs);
    return id;
  })();
}

export function endWrite(id: string, nowMs: number = Date.now()): void {
  const db = database();
  db.prepare('DELETE FROM vendor_writes WHERE id = ?').run(id);
  settle(db, nowMs);
}

/** Whether an address is one of a vendor that has an owner. Reads the owners once, for many addresses. */
export function ownedSites(nowMs: number = Date.now()): (address: string) => boolean {
  const owned = new Set(listOwnerships(nowMs).map(({ vendor }) => vendor));
  return (address) => owned.size > 0 && owned.has(canonicalVendor(address) ?? '');
}

/**
 * Why an agent gets no sign-in and no key for one of these vendors. Null when nobody owns them. It does not name the owner,
 * because not every agent may see it, and it offers no other key.
 */
export function ownedVendorRefusal(vendors: readonly string[], nowMs: number = Date.now()): string | null {
  const owned = listOwnerships(nowMs).filter(({ vendor }) => vendors.includes(vendor));
  if (owned.length === 0) return null;
  const reads = owned.some(({ readKeys }) => readKeys > 0);
  return `One agent alone writes at ${owned[0]!.label} here, and a sign-in or a key would let you write there too. ${reads
    ? 'What you may read comes through the connected servers of your project.'
    : 'There is no read-only key for it, so you get no access.'} Say in your report what has to be changed there, and do not look for another way in.`;
}
