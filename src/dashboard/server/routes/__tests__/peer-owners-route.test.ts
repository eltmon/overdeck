/** PAN-7886: the routes behind "Belongs to", through the real request gate and token registry. */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

const activity = vi.hoisted(() => vi.fn());
vi.mock('../../../../lib/activity-logger.js', async (importOriginal) => ({ ...(await importOriginal<object>()), emitActivityEntry: activity }));
const channel = vi.hoisted(() => ({ ofRequest: vi.fn((): unknown => null) }));
vi.mock('../../channel-peer.js', async (importOriginal) => ({ ...(await importOriginal<object>()), channelOfRequest: channel.ofRequest }));

const oldHome = process.env.OVERDECK_HOME;
const home = mkdtempSync(join(tmpdir(), 'pan-7886-routes-'));
process.env.OVERDECK_HOME = home;

const { ensureInternalToken, INTERNAL_TOKEN_HEADER } = await import('../../../../lib/internal-token.js');
const internalToken = ensureInternalToken();
const { _settleAccessTokenWritesForTests, createAccessToken, MACHINE_TOKEN_SCOPES } = await import('../../../../lib/access-tokens.js');
const { upsertLink } = await import('../../../../lib/anywhere/link-store.js');
const { closeOverdeckDatabase } = await import('../../../../lib/overdeck/infra.js');
const { registerDeviceConnection } = await import('../../device-connections.js');
const { remoteRequestGateLayer } = await import('../../remote-request-gate.js');
const { setDirectoryClient } = await import('../../services/directory-client.js');
const { DASHBOARD_CSRF_HEADER, dashboardCsrfToken, dashboardSessionCookieHeader } = await import('../dashboard-auth.js');
const { handlePeerOwnerChange, handlePeerOwners, peerOwnersRouteLayer } = await import('../peer-owners.js');

const KEY = 'd4'.repeat(32);
const DESK = 'machine:env-desk';
const app = Layer.mergeAll(remoteRequestGateLayer, peerOwnersRouteLayer);

async function send(method: 'GET' | 'PUT', headers: Record<string, string>, body?: unknown): Promise<{ status: number; json: Record<string, unknown> }> {
  const request = HttpServerRequest.fromWeb(new Request('http://dashboard.test/api/peer-owners', {
    method, headers: { ...headers, 'content-type': 'application/json' }, ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  })).modify({ remoteAddress: Option.some('192.0.2.45') });
  const response = await Effect.runPromise(Effect.scoped(Effect.flatMap(
    HttpRouter.toHttpEffect(app),
    (handler) => Effect.provideService(handler, HttpServerRequest.HttpServerRequest, request),
  ))) as unknown as { status: number; body: { body: Uint8Array } };
  return { status: response.status, json: JSON.parse(new TextDecoder().decode(response.body.body)) as Record<string, unknown> };
}

let owner: Record<string, string>;
let adminToken: Record<string, string>;
let machine: { id: string; headers: Record<string, string> };
const internal = { [INTERNAL_TOKEN_HEADER]: internalToken };

beforeAll(async () => {
  owner = { cookie: dashboardSessionCookieHeader().split(';')[0]!, [DASHBOARD_CSRF_HEADER]: dashboardCsrfToken() };
  adminToken = { authorization: `Bearer ${(await createAccessToken({ name: 'script', kind: 'token', scopes: ['admin'] })).token}` };
  const created = await createAccessToken({ name: 'machine:desk', kind: 'machine', scopes: MACHINE_TOKEN_SCOPES('operator'), machineKey: KEY, environmentId: 'env-desk', access: 'operator' });
  machine = { id: created.record.id, headers: { authorization: `Bearer ${created.token}` } };
  await upsertLink({ environmentId: 'env-desk', label: 'desk', machineKey: KEY, token: 'odk_x', access: 'operator', routes: [] });
});
afterAll(async () => {
  setDirectoryClient(null);
  await _settleAccessTokenWritesForTests();
  closeOverdeckDatabase();
  if (oldHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = oldHome;
  rmSync(home, { recursive: true, force: true });
});

describe('/api/peer-owners', () => {
  it('ac4: refuses an app with every right and the internal token', async () => {
    for (const headers of [adminToken, internal]) {
      expect((await send('GET', headers)).status).toBe(403);
      expect((await send('PUT', headers, { peer: DESK, owner: 'mine' })).status).toBe(403);
    }
  });

  it('ac4: refuses a linked machine', async () => {
    channel.ofRequest.mockReturnValue({ mode: 'link', remoteKeyHex: KEY, pairingId: null });
    try {
      expect((await send('PUT', machine.headers, { peer: DESK, owner: 'mine' })).status).toBe(403);
    } finally {
      channel.ofRequest.mockReturnValue(null);
    }
    // And its handler, should a scope ever let one through.
    const credential = { kind: 'machine', tokenId: machine.id, environmentId: 'env-desk', scopes: ['admin'], actor: 'operator', access: 'operator' } as const;
    expect(handlePeerOwners(credential as never).status).toBe(403);
    expect((await handlePeerOwnerChange(credential as never, JSON.stringify({ peer: DESK, owner: 'mine' }))).status).toBe(403);
  });

  it('ac1: shows a proven machine as mine, without a new link', async () => {
    expect((await send('GET', owner)).json).toEqual({ owners: {} });
    setDirectoryClient({ status: () => ({ machines: [{ environmentId: 'env-desk', publicKeyHex: KEY }] }) } as never);
    expect((await send('GET', owner)).json).toEqual({ owners: { [DESK]: { owner: 'mine', proof: 'account' } } });
  });

  it('ac2, ac4: the owner changes it, which closes what is open, and no proof changes it back', async () => {
    const close = vi.fn();
    registerDeviceConnection(machine.id, close);
    expect(await send('PUT', owner, { peer: DESK, owner: 'other' })).toEqual({ status: 200, json: { ok: true } });
    expect(close).toHaveBeenCalledOnce();
    expect(activity).toHaveBeenCalledWith(expect.objectContaining({ audience: 'feed', message: '"desk" belongs to somebody else now' }));
    expect((await send('GET', owner)).json).toEqual({ owners: { [DESK]: { owner: 'other', proof: 'owner-said' } } });
  });

  it('takes the word back with null', async () => {
    setDirectoryClient(null);
    expect((await send('PUT', owner, { peer: DESK, owner: null })).status).toBe(200);
    expect((await send('GET', owner)).json).toEqual({ owners: {} });
  });

  it('refuses a peer that is not connected, and a body that it does not know', async () => {
    expect((await send('PUT', owner, { peer: 'machine:env-gone', owner: 'other' })).status).toBe(404);
    for (const body of [{ peer: DESK }, { peer: DESK, owner: 'friend' }, { owner: 'mine' }, null, 'x']) expect((await send('PUT', owner, body)).status).toBe(400);
    expect((await send('GET', owner)).json).toEqual({ owners: {} });
  });
});
