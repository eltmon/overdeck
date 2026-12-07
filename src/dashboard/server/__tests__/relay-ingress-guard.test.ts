/**
 * PAN-5492 W-3: no raw upgrade listener runs for an MCP relay socket. Real sockets on
 * loopback and real timers: every wait ends on a response or a close, never a timeout.
 */
import { createServer, type Server } from 'node:http';
import { connect, type AddressInfo, type Socket } from 'node:net';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { WAKE_ROUTER_HEADER } from '../../../lib/workspace/workspace-wake-host.js';
import { markRelaySocket } from '../public-ingress.js';
import { installRawNodeHandlers } from '../server.js';

let server: Server;
let port: number;
/** When true, the server tags each new TCP connection as a relay socket. */
let markRelay = false;
/** PAN-6240: the via the tag carries when `markRelay` is true. */
let relayVia: 'passthrough' | 'gateway' = 'passthrough';
const upgradeSpy = vi.fn();
const requestSpy = vi.fn();

beforeEach(async () => {
  markRelay = false;
  relayVia = 'passthrough';
  upgradeSpy.mockReset();
  requestSpy.mockReset();
  server = createServer();
  installRawNodeHandlers(server);
  server.prependListener('connection', (socket: Socket) => {
    if (markRelay) markRelaySocket(socket, { clientIp: '198.51.100.7', via: relayVia });
  });
  server.on('upgrade', (_request, socket) => {
    upgradeSpy();
    socket.destroy();
  });
  server.on('request', (_request, response) => {
    requestSpy();
    response.writeHead(200, { 'Content-Type': 'text/plain', Connection: 'close' });
    response.end('ok');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  port = (server.address() as AddressInfo).port;
});

afterEach(async () => {
  server.closeAllConnections();
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

/** Send raw request bytes and collect everything the server writes until it closes the socket. */
function exchange(lines: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = connect(port, '127.0.0.1');
    let received = '';
    socket.setEncoding('utf8');
    socket.on('data', (chunk: string) => { received += chunk; });
    socket.on('close', () => resolve(received));
    socket.on('error', reject);
    socket.on('connect', () => socket.write(`${lines.join('\r\n')}\r\n\r\n`));
  });
}

function upgrade(path: string): Promise<string> {
  return exchange([
    `GET ${path} HTTP/1.1`,
    'Host: abcdefghijk2.mcp.overdeck.ai',
    'Connection: Upgrade',
    'Upgrade: websocket',
    'Sec-WebSocket-Version: 13',
    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
    'Tailscale-Funnel-Request: ?1',
  ]);
}

describe('setupRelayIngressGuard', () => {
  it.each(['/ws/terminal', '/ws/link', '/ws/rpc'])('answers a relay upgrade to %s with 403 and runs no later listener', async (path) => {
    markRelay = true;
    const response = await upgrade(path);
    expect(response.startsWith('HTTP/1.1 403 Forbidden\r\n')).toBe(true);
    expect(upgradeSpy).not.toHaveBeenCalled();
  });

  it('answers an upgrade on a gateway-tagged socket with 403 (PAN-6240)', async () => {
    markRelay = true;
    relayVia = 'gateway';
    const response = await upgrade('/ws/rpc');
    expect(response.startsWith('HTTP/1.1 403 Forbidden\r\n')).toBe(true);
    expect(upgradeSpy).not.toHaveBeenCalled();
  });

  it('lets an untagged upgrade reach a listener registered later', async () => {
    await upgrade('/ws/rpc');
    expect(upgradeSpy).toHaveBeenCalledTimes(1);
  });

  it('lets a plain relay request reach a request listener registered later', async () => {
    markRelay = true;
    const response = await exchange(['GET /x HTTP/1.1', 'Host: abcdefghijk2.mcp.overdeck.ai', 'Connection: close']);
    expect(response.startsWith('HTTP/1.1 200 OK\r\n')).toBe(true);
    expect(requestSpy).toHaveBeenCalledTimes(1);
  });

  const wakeRequest = ['GET / HTTP/1.1', 'Host: feature-pan-1.overdeck.localhost', `${WAKE_ROUTER_HEADER}: 1`, 'Connection: close'];

  it('answers a relay request carrying the wake-router marker with the untrusted-caller 404', async () => {
    markRelay = true;
    const response = await exchange(wakeRequest);
    expect(response.startsWith('HTTP/1.1 404 ')).toBe(true);
    expect(response.endsWith('\r\n\r\nNot found')).toBe(true);
    expect(requestSpy).not.toHaveBeenCalled();
  });

  it('treats the same wake request without the tag as a trusted local caller', async () => {
    const response = await exchange(wakeRequest);
    expect(response.endsWith('\r\n\r\nNot found')).toBe(false);
    expect(requestSpy).not.toHaveBeenCalled();
  });
});
