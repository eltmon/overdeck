import { createServer as createHttpServer, type Server } from 'node:http';
import { connect, createServer as createTcpServer, type AddressInfo, type Server as TcpServer, type Socket } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

import { setupBrowserTunnelWebSocket } from '../../../../dashboard/server/ws-browser-tunnel.js';
import { MACHINE_TOKEN_SCOPES } from '../../../access-tokens.js';
import { checkTunnelTarget, resolveTunnelDestination } from '../tunnel-destination-policy.js';
import { connectThroughProxy, proxyUnsupportedMessage, selectUpstreamProxy, type UpstreamProxy } from '../upstream-proxy.js';

// PAN-6047 WI-11 (§5.5, ORCA-30): the owner's upstream proxy.

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (closers.length > 0) await closers.pop()!();
});

function listen<T extends Server | TcpServer>(server: T): Promise<number> {
  closers.push(() => new Promise<void>((resolve) => { (server as Server).closeAllConnections?.(); server.close(() => resolve()); }));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

const tcpConnect = (host: string, port: number): Socket => connect({ host, port });

describe('selectUpstreamProxy', () => {
  const target = { host: 'example.test', port: 443 };

  it('prefers browser.network.upstream_proxy over HTTPS_PROXY', () => {
    const proxy = selectUpstreamProxy(target, { url: 'socks5://cfg.test:1080', bypass: '' }, { HTTPS_PROXY: 'http://env.test:3128' });
    expect(proxy.kind).toBe('socks5');
    expect((proxy as Extract<UpstreamProxy, { kind: 'socks5' }>).url.host).toBe('cfg.test:1080');
    const fromEnv = selectUpstreamProxy(target, { url: '', bypass: '' }, { https_proxy: 'env.test:3128' });
    expect(fromEnv.kind).toBe('http');
  });

  it('goes direct for NO_PROXY matches and always for loopback', () => {
    const env = { HTTPS_PROXY: 'http://env.test:3128', NO_PROXY: '.internal,localhost' };
    expect(selectUpstreamProxy({ host: 'db.internal', port: 5432 }, null, env)).toEqual({ kind: 'direct' });
    expect(selectUpstreamProxy({ host: 'localhost', port: 3000 }, null, env)).toEqual({ kind: 'direct' });
    expect(selectUpstreamProxy({ host: '127.0.0.1', port: 3000 }, { url: 'http://cfg.test:3128', bypass: '<-loopback>' }, {})).toEqual({ kind: 'direct' });
    expect(selectUpstreamProxy(target, null, {})).toEqual({ kind: 'direct' });
  });

  it('reports an unsupported scheme instead of dialing directly', () => {
    expect(selectUpstreamProxy(target, null, { ALL_PROXY: 'ftp://files.test:21' })).toEqual({ kind: 'unsupported', protocol: 'ftp:' });
    expect(proxyUnsupportedMessage('ftp:')).toBe('The upstream proxy ftp is not supported; use an http or socks5 proxy.');
  });
});

describe('connectThroughProxy', () => {
  it('sends CONNECT host:port with Basic auth from the URL credentials and carries bytes after 200', async () => {
    let head = '';
    const proxyServer = createTcpServer((client) => {
      client.once('data', (data) => {
        head = String(data);
        client.write('HTTP/1.1 200 Connection established\r\n\r\nhello');
        client.on('data', (more) => client.write(`echo:${String(more)}`));
      });
    });
    const proxyPort = await listen(proxyServer);
    const socket = await connectThroughProxy(
      { host: 'example.test', port: 443 },
      { kind: 'http', url: new URL(`http://al%40ice:s3cret@127.0.0.1:${proxyPort}`) },
      { connect: tcpConnect },
    );
    closers.push(() => socket.destroy());
    expect(head.split('\r\n')[0]).toBe('CONNECT example.test:443 HTTP/1.1');
    expect(head).toContain(`Proxy-Authorization: Basic ${Buffer.from('al@ice:s3cret').toString('base64')}`);
    const received: string[] = [];
    socket.on('data', (data) => received.push(String(data)));
    socket.write('ping');
    await vi.waitFor(() => expect(received.join('')).toBe('helloecho:ping'));
  });

  it('refuses a proxy that answers 407', async () => {
    const proxyServer = createTcpServer((client) => client.once('data', () => client.end('HTTP/1.1 407 Proxy Authentication Required\r\n\r\n')));
    const proxyPort = await listen(proxyServer);
    await expect(
      connectThroughProxy({ host: 'example.test', port: 443 }, { kind: 'http', url: new URL(`http://127.0.0.1:${proxyPort}`) }, { connect: tcpConnect }),
    ).rejects.toThrow('HTTP 407');
  });
});

/** A SOCKS5 proxy that requires username/password and then connects to 127.0.0.1:<port>. */
async function socksProxy(expected: { username: string; password: string }) {
  const seen: { methods: number[]; username?: string; password?: string; host?: string; port?: number } = { methods: [] };
  const server = createTcpServer((client) => {
    let stage = 0;
    client.on('data', (data) => {
      if (stage === 0) {
        seen.methods = [...data.subarray(2, 2 + data[1]!)];
        client.write(Buffer.from([5, 2]));
        stage = 1;
      } else if (stage === 1) {
        const userLength = data[1]!;
        seen.username = data.subarray(2, 2 + userLength).toString();
        const passLength = data[2 + userLength]!;
        seen.password = data.subarray(3 + userLength, 3 + userLength + passLength).toString();
        const ok = seen.username === expected.username && seen.password === expected.password;
        client.write(Buffer.from([1, ok ? 0 : 1]));
        stage = 2;
      } else if (stage === 2) {
        const length = data[4]!;
        seen.host = data.subarray(5, 5 + length).toString();
        seen.port = data.readUInt16BE(5 + length);
        const upstream = connect(seen.port, '127.0.0.1', () => {
          client.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]));
          upstream.pipe(client);
          client.pipe(upstream);
        });
        upstream.on('error', () => client.destroy());
        stage = 3;
      }
    });
  });
  return { port: await listen(server), seen };
}

describe('the tunnel through an upstream proxy', () => {
  async function owner(selectProxy: () => UpstreamProxy): Promise<number> {
    const server = createHttpServer();
    setupBrowserTunnelWebSocket(server, {
      channelOf: () => ({ mode: 'link', remoteKeyHex: 'ab'.repeat(32), pairingId: null }),
      authorize: () => ({
        ok: true,
        credential: { kind: 'machine', tokenId: 't', environmentId: 'env-home', scopes: MACHINE_TOKEN_SCOPES('operator'), actor: 'operator', access: 'operator' },
      }),
      resolve: (destination) => resolveTunnelDestination(destination, { refusedPorts: async () => new Set() }),
      selectProxy,
      checkTarget: (destination) => checkTunnelTarget(destination, { refusedPorts: async () => new Set() }),
    });
    return listen(server);
  }

  async function ask(port: number, host: string, targetPort: number) {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws/browser-tunnel`);
    closers.push(() => ws.terminate());
    await new Promise<void>((resolve, reject) => {
      ws.once('open', () => resolve());
      ws.once('error', reject);
    });
    const reply = new Promise<Record<string, unknown>>((resolve) => ws.once('message', (data) => resolve(JSON.parse(String(data)))));
    ws.send(JSON.stringify({ v: 1, host, port: targetPort, privateNetwork: 'all' }));
    return reply;
  }

  it('signs in to a SOCKS5 proxy with the URL username and password and answers ok', async () => {
    const target = createTcpServer((socket) => socket.end());
    const targetPort = await listen(target);
    const proxy = await socksProxy({ username: 'bob', password: 'pw' });
    const port = await owner(() => ({ kind: 'socks5', url: new URL(`socks5://bob:pw@127.0.0.1:${proxy.port}`) }));
    expect(await ask(port, 'service.test', targetPort)).toEqual({ ok: true });
    expect(proxy.seen).toMatchObject({ methods: [0, 2], username: 'bob', password: 'pw', host: 'service.test', port: targetPort });
  });

  it('answers proxy_unsupported for an ftp proxy, and still blocks metadata names before the proxy', async () => {
    const port = await owner(() => ({ kind: 'unsupported', protocol: 'ftp:' }));
    expect(await ask(port, 'example.test', 443)).toEqual({
      ok: false,
      code: 'proxy_unsupported',
      message: 'The upstream proxy ftp is not supported; use an http or socks5 proxy.',
    });
    const proxied = await owner(() => ({ kind: 'http', url: new URL('http://127.0.0.1:9') }));
    expect(await ask(proxied, 'metadata.google.internal', 80)).toMatchObject({ ok: false, code: 'destination_blocked' });
  });
});
