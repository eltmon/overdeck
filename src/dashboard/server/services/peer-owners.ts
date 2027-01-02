/**
 * PAN-7886: whose a linked machine or a connected app is. A peer calls this dashboard with a credential of its own, and
 * its key names it across unlinks and refreshed tokens. The rows are in `lib/overdeck/peer-owner-records.ts`.
 *
 * Only the owner's word makes a peer somebody else's (`foreignPeerOf`). The directory of the owner's overdeck.ai account
 * proves the owner's own machines, which changes only what the settings show: a peer that is not known works as the
 * owner's own too.
 */
import type { DirectoryMachine } from '@overdeck/contracts';

import { listActiveRecordsOfKind, type PublicAccessTokenRecord } from '../../../lib/access-tokens.js';
import { linksSnapshot } from '../../../lib/anywhere/link-store.js';
import { getPeerOwner, proveMine } from '../../../lib/overdeck/peer-owner-records.js';
import { closeChannelsForPeer } from '../channel-listener.js';
import { closeDeviceConnections } from '../device-connections.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';
import type { DirectoryClient } from './directory-client.js';

const machinePeer = (environmentId: string): string => `machine:${environmentId}`;

interface PeerFields {
  readonly kind?: string;
  readonly environmentId?: string;
  readonly clientId?: string;
  readonly agentId?: string;
  readonly oauthClientId?: string;
}

function peerKey({ kind, environmentId, clientId, agentId, oauthClientId }: PeerFields, tokenId: string): string | null {
  switch (kind) {
    case 'machine': return environmentId ? machinePeer(environmentId) : null;
    case 'connector': return clientId ? `connector:${clientId}` : null;
    case 'token':
      // The token of an agent is the owner's own. An OAuth token changes at each refresh, so its client names it.
      if (agentId !== undefined) return null;
      return oauthClientId === undefined ? `token:${tokenId}` : `oauth:${oauthClientId}`;
    default: return null;
  }
}

/** The peer behind a credential. Null for the owner, their devices and agents, and for a teammate. */
export function peerOf(credential: DashboardCredential | null): string | null {
  return credential !== null && 'tokenId' in credential ? peerKey(credential, credential.tokenId) : null;
}

export function peerOfRecord(record: PublicAccessTokenRecord): string | null {
  return peerKey(record, record.id);
}

/** The peer key when the owner said that the peer is somebody else's. Throws when that cannot be read: then nothing may pass. */
export function foreignPeerOf(credential: DashboardCredential | null): string | null {
  const peer = peerOf(credential);
  return peer !== null && getPeerOwner(peer)?.owner === 'other' ? peer : null;
}

const peerRecords = (): PublicAccessTokenRecord[] => (['machine', 'connector', 'token'] as const).flatMap((kind) => listActiveRecordsOfKind(kind));

export const hasActiveRecord = (peer: string): boolean => peerRecords().some((record) => peerOfRecord(record) === peer);

const activeLinks = () => linksSnapshot().filter((link) => link.revokedAt === null);

/** Every peer with a live link or credential, with the name that the settings show. */
export function livePeers(): Map<string, string> {
  const peers = new Map<string, string>();
  for (const record of peerRecords()) {
    const peer = peerOfRecord(record);
    if (peer !== null) peers.set(peer, record.name.replace(/^machine:/, '').replace(/ \(OAuth\)$/, ''));
  }
  for (const { environmentId, label } of activeLinks()) peers.set(machinePeer(environmentId), label);
  return peers;
}

/** Somebody else can send something from a machine or an app that is connected now. */
export const hasForeignPeer = (): boolean => [...livePeers().keys()].some((peer) => getPeerOwner(peer)?.owner === 'other');

/** Each linked machine that the account's directory lists with the pinned key is the owner's own. An id alone is no proof. */
export function proveOwnMachines(machines: readonly Pick<DirectoryMachine, 'environmentId' | 'publicKeyHex'>[]): void {
  const keys = new Map(machines.map(({ environmentId, publicKeyHex }) => [environmentId, publicKeyHex]));
  for (const { environmentId, machineKey } of [...activeLinks(), ...listActiveRecordsOfKind('machine')]) {
    if (environmentId && machineKey && keys.get(environmentId) === machineKey) proveMine(machinePeer(environmentId), Date.now());
  }
}

/** So a machine that was linked before this existed gets its fact at the next start, without a new link. */
export function proveOwnMachinesFrom(directory: Pick<DirectoryClient, 'on'>): void {
  directory.on('welcome', ({ machines }) => proveOwnMachines(machines));
  directory.on('directory', ({ machines }) => proveOwnMachines(machines));
}

/** Ends what the peer has open, so that its next request meets the new rule. */
export function closePeerConnections(peer: string): void {
  for (const record of peerRecords()) {
    if (peerOfRecord(record) !== peer) continue;
    closeDeviceConnections(record.id);
    const key = record.machineKey ?? record.connectorKey;
    if (key) closeChannelsForPeer(key);
  }
}
