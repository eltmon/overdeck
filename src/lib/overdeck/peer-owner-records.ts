/**
 * PAN-7886: whose a linked machine or a connected app is, in `overdeck.db` (`peer_owners`).
 *
 * This is the only module that reads or writes the table. One row for each peer key (`machine:<environmentId>`,
 * `connector:<clientId>`, `oauth:<clientId>` or `token:<tokenId>`; `services/peer-owners.ts` makes them). No row means
 * that it is not known, and such a peer works as the owner's own.
 *
 * `proof` says how it is known: `account` when the directory of the owner's overdeck.ai account lists the machine with
 * its pinned key, `owner-said` when the owner chose it in the settings. The owner's word outranks a proof, so a proof
 * never changes a row. A row outlives an unlink: a machine that is linked again is still somebody else's.
 *
 * The table is created here, idempotently, the first time each database handle is used (the `foreign-message-records.ts`
 * pattern). Nothing here catches an error: a caller that cannot read whose a peer is must not let it pass.
 */
import type { PeerOwner } from '@overdeck/contracts';

import type { SqliteDatabase } from '../database/driver.js';
import { getOverdeckDatabase } from './infra.js';

const CREATE_TABLE = 'CREATE TABLE IF NOT EXISTS `peer_owners` (`peer` text PRIMARY KEY NOT NULL, `owner` text NOT NULL, `proof` text NOT NULL, `set_at` integer NOT NULL)';

const tableReady = new WeakSet<SqliteDatabase>();

function database(): SqliteDatabase {
  const db = getOverdeckDatabase();
  if (!tableReady.has(db)) {
    // Not `runSchemaTopUp`: it only logs a failure, and then this handle would stay without the table.
    db.exec(CREATE_TABLE);
    tableReady.add(db);
  }
  return db;
}

export function getPeerOwner(peer: string): PeerOwner | null {
  return database().prepare('SELECT owner, proof FROM peer_owners WHERE peer = ?').get<{ owner: PeerOwner['owner']; proof: PeerOwner['proof'] }>(peer) ?? null;
}

export function listPeerOwners(): ({ readonly peer: string } & PeerOwner)[] {
  return database().prepare('SELECT peer, owner, proof FROM peer_owners ORDER BY peer').all<{ peer: string; owner: PeerOwner['owner']; proof: PeerOwner['proof'] }>();
}

/** The owner's own choice. It replaces every earlier row. */
export function sayPeerOwner(peer: string, owner: PeerOwner['owner'], nowMs: number): void {
  database().prepare(`
    INSERT INTO peer_owners (peer, owner, proof, set_at) VALUES (?, ?, 'owner-said', ?)
    ON CONFLICT (peer) DO UPDATE SET owner = excluded.owner, proof = excluded.proof, set_at = excluded.set_at
  `).run(peer, owner, nowMs);
}

/** A proof that the peer is the owner's own. It changes nothing where a row exists. */
export function proveMine(peer: string, nowMs: number): void {
  database().prepare("INSERT INTO peer_owners (peer, owner, proof, set_at) VALUES (?, 'mine', 'account', ?) ON CONFLICT (peer) DO NOTHING").run(peer, nowMs);
}

export function forgetPeerOwner(peer: string): void {
  database().prepare('DELETE FROM peer_owners WHERE peer = ?').run(peer);
}
