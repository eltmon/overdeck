import { createServer as createHttpServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { MACHINE_TOKEN_SCOPES } from '../../../lib/access-tokens.js';
import type { ChannelMarker } from '../channel-peer.js';
import type { DashboardCredential } from '../routes/dashboard-auth.js';
import { setupBrowserBridgeWebSocket, type BrowserBridgeDeps } from '../ws-browser-bridge.js';

// PAN-6047 WI-19: the linked machine's /ws/browser-bridge door.

const LINK: ChannelMarker = { mode: 'link', remoteKeyHex: 'ab'.repeat(32), pairingId: null };
const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
});

const machine = (actor: 'operator' | { agentId: string } = 'operator'): DashboardCredential => ({
  kind: 'machine',
  tokenId: 't',
  environmentId: 'env-home',
  scopes: MACHINE_TOKEN_SCOPES('operator'),
  actor,
  access: 'operator',
});

async function door(deps: Partial<BrowserBridgeDeps>): Promise<number> {
  const server: Server = createHttpServer();
  setupBrowserBridgeWebSocket(server, { channelOf: () => LINK, authorize: () => ({ ok: true, credential: machine() }), ...deps });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  closers.push(() => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }));
  return (server.address() as AddressInfo).port;
}

function open(port: number) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser-bridge`);
  ws.on('error', () => undefined);
  closers.push(() => ws.terminate());
  return ws;
}

const status = (ws: WebSocket) =>
  new Promise<number>((resolve) => ws.on('unexpected-response', (_request, response) => resolve(response.statusCode ?? 0)));

describe('/ws/browser-bridge', () => {
  it('refuses an upgrade without a secure channel and an agent actor', async () => {
    expect(await status(open(await door({ channelOf: () => null })))).toBe(403);
    expect(await status(open(await door({ authorize: () => ({ ok: true, credential: machine({ agentId: 'agent-pan-1' }) }) })))).toBe(403);
  });

  it("registers home's bridge under the credential's environment", async () => {
    const register = vi.fn();
    const ws = open(await door({ registry: () => ({ register }) }));
    await new Promise<void>((resolve) => ws.once('open', () => resolve()));
    await vi.waitFor(() => expect(register).toHaveBeenCalledWith('env-home', expect.anything()));
  });
});
