/** PAN-7886: whose a linked machine or a connected app is, by its credential and by the account's directory. */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { DirectoryToMachineFrame } from '@overdeck/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const closed = vi.hoisted(() => ({ connections: vi.fn(() => 1), channels: vi.fn(() => 1) }));
vi.mock('../../device-connections.js', () => ({ closeDeviceConnections: closed.connections }));
vi.mock('../../channel-listener.js', () => ({ closeChannelsForPeer: closed.channels }));

import { _resetAccessTokensForTests, _settleAccessTokenWritesForTests, createAccessToken, MACHINE_TOKEN_SCOPES, revokeAccessToken } from '../../../../lib/access-tokens.js';
import { _resetLinkStoreForTests, _settleLinkStoreWritesForTests, markLinkRevoked, removeLink, upsertLink } from '../../../../lib/anywhere/link-store.js';
import { closeOverdeckDatabase } from '../../../../lib/overdeck/infra.js';
import { getPeerOwner, sayPeerOwner } from '../../../../lib/overdeck/peer-owner-records.js';
import type { DashboardCredential } from '../../routes/dashboard-auth.js';
import { closePeerConnections, foreignPeerOf, livePeers, peerOf, peerOfRecord, proveOwnMachinesFrom } from '../peer-owners.js';

const KEY = 'd4'.repeat(32);
const OTHER_KEY = 'e5'.repeat(32);
const CLIENT = '0b5c9e7a-4c1d-4f2e-9a3b-6d7e8f901234';
const APP = `odc_${'a'.repeat(32)}`;
const before = process.env.OVERDECK_HOME;
let home: string;

const link = () => upsertLink({ environmentId: 'env-desk', label: 'desk', machineKey: KEY, token: 'odk_x', access: 'operator', routes: [] });
const inbound = () => createAccessToken({ name: 'machine:desk', kind: 'machine', scopes: MACHINE_TOKEN_SCOPES('operator'), machineKey: KEY, environmentId: 'env-desk', access: 'operator' });
const oauth = (family: string) => createAccessToken({
  name: 'ChatGPT (OAuth)', kind: 'token', scopes: ['tell'], oauthClientId: APP, oauthFamilyId: family.repeat(32), expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
});

/** The frames of the account's directory, as `DirectoryClient` hands them out. */
function directory() {
  const handlers = new Map<string, (frame: never) => void>();
  proveOwnMachinesFrom({ on: (type, handler) => { handlers.set(type, handler as never); return () => true; } });
  return (type: 'welcome' | 'directory', machines: { environmentId: string; publicKeyHex: string }[]) =>
    handlers.get(type)?.({ type, machines } as unknown as DirectoryToMachineFrame as never);
}

beforeEach(async () => {
  closeOverdeckDatabase();
  home = await mkdtemp(join(tmpdir(), 'pan-7886-peers-'));
  process.env.OVERDECK_HOME = home;
  _resetAccessTokensForTests();
  _resetLinkStoreForTests();
  vi.clearAllMocks();
});
afterEach(async () => {
  await _settleAccessTokenWritesForTests();
  await _settleLinkStoreWritesForTests();
  closeOverdeckDatabase();
  _resetAccessTokensForTests();
  _resetLinkStoreForTests();
  if (before === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = before;
  await rm(home, { recursive: true, force: true });
});

const token = (more: object): DashboardCredential => ({ kind: 'token', tokenId: 't', scopes: ['admin'], ...more });

describe('the key of a peer', () => {
  it.each<[string, DashboardCredential | null, string | null]>([
    ['the operator of a machine', { kind: 'machine', tokenId: 't', environmentId: 'env-desk', scopes: [], actor: 'operator', access: 'operator' }, 'machine:env-desk'],
    ['an agent on a machine', { kind: 'machine', tokenId: 't', environmentId: 'env-desk', scopes: [], actor: { agentId: 'a' }, access: 'operator' }, 'machine:env-desk'],
    ['a connector', { kind: 'connector', tokenId: 't', clientId: CLIENT, connectorKey: KEY, scopes: [] }, `connector:${CLIENT}`],
    ['an app that signed in', token({ oauthClientId: APP }), `oauth:${APP}`],
    ['a plain token', token({}), 'token:t'],
    ['the token of an agent', token({ agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' }), null],
    ['the dashboard session', { kind: 'root-session' }, null],
    ['the internal token', { kind: 'internal-token' }, null],
    ['a paired device', { kind: 'device', deviceId: 'd', scopes: ['admin'] }, null],
    ['a phone', { kind: 'phone', tokenId: 't', clientId: CLIENT, phoneKey: KEY, scopes: [] }, null],
    ['a teammate', { kind: 'member', tokenId: 't', userId: 'u', orgId: 'o', login: 'ada', scopes: [] }, null],
    ['a local caller', null, null],
  ])('of %s', (_who, credential, peer) => {
    expect(peerOf(credential)).toBe(peer);
    if (peer !== null) sayPeerOwner(peer, 'other', 1);
    expect(foreignPeerOf(credential)).toBe(peer);
  });

  it('ac5: stays the same when an app gets a new token', async () => {
    const first = (await oauth('1')).record;
    sayPeerOwner(peerOfRecord(first)!, 'other', 1);
    await revokeAccessToken(first.id);
    const second = (await oauth('1')).record;
    expect(second.id).not.toBe(first.id);
    expect(foreignPeerOf(token({ tokenId: second.id, oauthClientId: second.oauthClientId }))).toBe(`oauth:${APP}`);
  });

  it('is foreign only when the owner said so', () => {
    expect(foreignPeerOf(token({}))).toBeNull();
    sayPeerOwner('token:t', 'mine', 1);
    expect(foreignPeerOf(token({}))).toBeNull();
  });
});

describe('the proof of the account', () => {
  it.each(['welcome', 'directory'] as const)('ac1: a %s frame proves a machine that was linked before', async (type) => {
    await link();
    directory()(type, [{ environmentId: 'env-desk', publicKeyHex: KEY }]);
    expect(getPeerOwner('machine:env-desk')).toEqual({ owner: 'mine', proof: 'account' });
  });

  it('ac1: proves a machine that only links to us, and nothing with another key or after the link ended', async () => {
    const frame = directory();
    frame('directory', [{ environmentId: 'env-desk', publicKeyHex: KEY }]);
    expect(getPeerOwner('machine:env-desk')).toBeNull();
    const { link: ended } = await link();
    frame('directory', [{ environmentId: 'env-desk', publicKeyHex: OTHER_KEY }]);
    expect(getPeerOwner('machine:env-desk')).toBeNull();
    await markLinkRevoked(ended.id);
    frame('directory', [{ environmentId: 'env-desk', publicKeyHex: KEY }]);
    expect(getPeerOwner('machine:env-desk')).toBeNull();
    await inbound();
    frame('directory', [{ environmentId: 'env-desk', publicKeyHex: KEY }]);
    expect(getPeerOwner('machine:env-desk')).toEqual({ owner: 'mine', proof: 'account' });
  });

  it('ac2, ac5: never changes the word of the owner, also after an unlink and a new link', async () => {
    const { link: first } = await link();
    sayPeerOwner('machine:env-desk', 'other', 1);
    await removeLink(first.id);
    await link();
    directory()('directory', [{ environmentId: 'env-desk', publicKeyHex: KEY }]);
    expect(getPeerOwner('machine:env-desk')).toEqual({ owner: 'other', proof: 'owner-said' });
  });
});

describe('a live peer', () => {
  it('has the name that the settings show', async () => {
    await link();
    await createAccessToken({ name: 'Hermes', kind: 'connector', scopes: ['tell'], connectorKey: OTHER_KEY, clientId: CLIENT });
    await oauth('1');
    await createAccessToken({ name: 'agent-pan-1', kind: 'token', scopes: ['tell'], agentId: 'agent-pan-1', agentKind: 'agent', role: 'work' });
    expect([...livePeers()].sort()).toEqual([[`connector:${CLIENT}`, 'Hermes'], ['machine:env-desk', 'desk'], [`oauth:${APP}`, 'ChatGPT']]);
  });

  it('ac4: loses its own sockets and channels, and no other does', async () => {
    const machine = (await inbound()).record;
    await createAccessToken({ name: 'Hermes', kind: 'connector', scopes: ['tell'], connectorKey: OTHER_KEY, clientId: CLIENT });
    const apps = [(await oauth('1')).record.id, (await oauth('2')).record.id];
    closePeerConnections('machine:env-desk');
    expect(closed.connections.mock.calls).toEqual([[machine.id]]);
    expect(closed.channels.mock.calls).toEqual([[KEY]]);
    vi.clearAllMocks();
    closePeerConnections(`connector:${CLIENT}`);
    expect(closed.channels.mock.calls).toEqual([[OTHER_KEY]]);
    vi.clearAllMocks();
    closePeerConnections(`oauth:${APP}`);
    expect(closed.connections.mock.calls.flat().sort()).toEqual([...apps].sort());
    expect(closed.channels).not.toHaveBeenCalled();
  });
});
