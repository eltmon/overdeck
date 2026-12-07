import { EventEmitter } from 'node:events';
import { createServer as createHttpServer } from 'node:http';
import { connect, createServer as createTcpServer, type AddressInfo, type Server, type Socket } from 'node:net';

import { afterEach, describe, expect, it, vi } from 'vitest';
import { createWebSocketStream, WebSocket, WebSocketServer } from 'ws';

import { LinkUnavailableError } from '../../../anywhere/link-client.js';
import {
  createLinkTunnelOpener,
  LINKED_FAILURE_TTL_MS,
  LinkedSocksServers,
  TunnelOpenError,
  WARM_TUNNEL_IDLE_MS,
  WarmTunnelPool,
  type LinkedSocksDeps,
} from '../linked-socks.js';
import { parseTunnelDestination, type TunnelDestination } from '../tunnel-protocol.js';

// PAN-6047 WI-12 (§5.6, D-5, D-6, D-7): home's SOCKS servers.

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  vi.useRealTimers();
  while (closers.length > 0) await closers.pop()!();
});

function listen(server: Server | ReturnType<typeof createHttpServer>): Promise<number> {
  closers.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve((server.address() as AddressInfo).port)));
}

/** A stand-in owner: answers by host name and pipes to 127.0.0.1:<port> after ok. */
async function fakeOwner(): Promise<{ port: number; destinations: TunnelDestination[] }> {
  const destinations: TunnelDestination[] = [];
  const wss = new WebSocketServer({ host: '127.0.0.1', port: 0 });
  await new Promise<void>((resolve) => wss.once('listening', () => resolve()));
  closers.push(() => new Promise<void>((resolve) => { for (const client of wss.clients) client.terminate(); wss.close(() => resolve()); }));
  wss.on('connection', (ws) => {
    ws.once('message', (data) => {
      const destination = parseTunnelDestination(String(data))!;
      destinations.push(destination);
      const failure = {
        'blocked.test': ['destination_blocked', 'Port 3011 is one of Overdeck\'s own ports on this machine.'],
        'dns.test': ['dns_failed', 'dns.test does not resolve on this machine.'],
        'refused.test': ['connect_refused', 'Nothing is listening on refused.test:1.'],
        'broken.test': ['connect_failed', 'It broke.'],
      }[destination.host];
      if (failure) {
        ws.send(JSON.stringify({ ok: false, code: failure[0], message: failure[1] }));
        ws.close(1000);
        return;
      }
      const tcp = connect(destination.port, '127.0.0.1', () => {
        ws.send(JSON.stringify({ ok: true }));
        const stream = createWebSocketStream(ws);
        stream.pipe(tcp);
        tcp.pipe(stream);
        stream.on('error', () => tcp.destroy());
        tcp.on('error', () => stream.destroy());
      });
    });
  });
  return { port: (wss.address() as AddressInfo).port, destinations };
}

const openTo = (ownerPort: number) => async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${ownerPort}/ws/browser-tunnel`);
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve());
    ws.once('error', reject);
  });
  return ws;
};

function servers(deps: Partial<LinkedSocksDeps> & Pick<LinkedSocksDeps, 'openTunnel'>): LinkedSocksServers {
  const instance = new LinkedSocksServers({ privateNetwork: (policyClass) => (policyClass === 'agents' ? 'loopback' : 'all'), label: () => 'laptop', ...deps });
  closers.push(() => instance.closeAll());
  return instance;
}

/** A SOCKS5 CONNECT to `host:port` by name; resolves with the reply byte and the socket. */
function socksConnect(socksPort: number, host: string, port: number): Promise<{ reply: number; socket: Socket }> {
  return new Promise((resolve, reject) => {
    const socket = connect(socksPort, '127.0.0.1');
    closers.push(() => socket.destroy());
    let stage = 0;
    let buffered = Buffer.alloc(0);
    socket.on('error', reject);
    socket.on('connect', () => socket.write(Buffer.from([5, 1, 0])));
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      if (stage === 0 && buffered.byteLength >= 2) {
        buffered = buffered.subarray(2);
        stage = 1;
        const name = Buffer.from(host);
        const portBytes = Buffer.alloc(2);
        portBytes.writeUInt16BE(port);
        socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.byteLength]), name, portBytes]));
      }
      if (stage === 1 && buffered.byteLength >= 10) {
        socket.off('data', onData);
        const rest = buffered.subarray(10);
        if (rest.byteLength > 0) socket.unshift(rest);
        resolve({ reply: buffered[1]!, socket });
      }
    };
    socket.on('data', onData);
  });
}

const readAll = (socket: Socket, expected: string) =>
  new Promise<string>((resolve) => {
    let text = '';
    socket.on('data', (chunk) => {
      text += String(chunk);
      if (text.length >= expected.length) resolve(text);
    });
  });

describe('LinkedSocksServers', () => {
  it('sends the destination frame on the tunnel and pipes bytes after ok', async () => {
    const target = createTcpServer((socket) => socket.on('data', (data) => socket.write(`echo:${String(data)}`)));
    const targetPort = await listen(target);
    const owner = await fakeOwner();
    const socks = servers({ openTunnel: openTo(owner.port) });
    const { reply, socket } = await socksConnect(await socks.portFor('env-lap', 'default'), 'localhost', targetPort);
    expect(reply).toBe(0x00);
    expect(owner.destinations).toEqual([{ v: 1, host: 'localhost', port: targetPort, privateNetwork: 'all' }]);
    const echoed = readAll(socket, 'echo:hello');
    socket.write('hello');
    expect(await echoed).toBe('echo:hello');
  });

  it("sends the agents class's configured privateNetwork", async () => {
    const target = createTcpServer((socket) => socket.end());
    const targetPort = await listen(target);
    const owner = await fakeOwner();
    const socks = servers({ openTunnel: openTo(owner.port) });
    await socksConnect(await socks.portFor('env-lap', 'agents'), 'localhost', targetPort);
    expect(owner.destinations[0]?.privateNetwork).toBe('loopback');
  });

  it('maps each failure to its SOCKS reply and records it for 30 s', async () => {
    let nowMs = 1_000;
    const owner = await fakeOwner();
    const socks = servers({ openTunnel: openTo(owner.port), now: () => nowMs });
    const port = await socks.portFor('env-lap', 'default');
    const cases = [
      ['blocked.test', 0x02, 'destination_blocked', "Port 3011 is one of Overdeck's own ports on this machine."],
      ['dns.test', 0x04, 'dns_failed', 'dns.test does not resolve on laptop.'],
      ['refused.test', 0x05, 'connect_refused', 'Nothing is listening on refused.test:1 on laptop.'],
      ['broken.test', 0x01, 'connect_failed', 'It broke.'],
    ] as const;
    for (const [host, reply, code, message] of cases) {
      expect((await socksConnect(port, host, 1)).reply, host).toBe(reply);
      expect(socks.failureFor('env-lap', host, 1), host).toEqual({ code, message, at: 1_000 });
    }
    nowMs += LINKED_FAILURE_TTL_MS;
    expect(socks.failureFor('env-lap', 'dns.test', 1)).toBeNull();
  });

  it('answers 0x03 and records machine-offline when the link is offline', async () => {
    const socks = servers({
      openTunnel: async () => {
        throw new TunnelOpenError('machine-offline', 'laptop is offline');
      },
    });
    expect((await socksConnect(await socks.portFor('env-lap', 'default'), 'localhost', 3000)).reply).toBe(0x03);
    expect(socks.failureFor('env-lap', 'localhost', 3000)).toMatchObject({ code: 'machine-offline', message: 'laptop is offline.' });
  });
});

describe('createLinkTunnelOpener', () => {
  it('turns an offline link into machine-offline', async () => {
    const open = createLinkTunnelOpener({
      token: async () => 'odk_token',
      openSocket: async () => {
        throw new LinkUnavailableError('machine-offline', 'laptop is offline');
      },
      label: () => 'laptop',
    });
    await expect(open('env-lap')).rejects.toMatchObject({ code: 'machine-offline' });
  });

  it('turns a 404 upgrade into peer-unsupported naming pan machines update', async () => {
    const older = createHttpServer();
    older.on('upgrade', (_request, socket) => socket.end('HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n'));
    const port = await listen(older);
    let seenAuthorization: string | undefined;
    older.prependListener('upgrade', (request) => {
      seenAuthorization = request.headers.authorization;
    });
    const open = createLinkTunnelOpener({
      token: async () => 'odk_token',
      openSocket: async () => connect(port, '127.0.0.1'),
      label: () => 'laptop',
    });
    const error = await open('env-lap').catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(TunnelOpenError);
    expect(error).toMatchObject({ code: 'peer-unsupported' });
    expect((error as Error).message).toContain('pan machines update');
    expect(seenAuthorization).toBe('Bearer odk_token');
  });

  it('records peer-unsupported through a SOCKS server', async () => {
    const socks = servers({
      openTunnel: async () => {
        throw new TunnelOpenError('peer-unsupported', 'laptop runs an Overdeck version without browser tunnels. Update it with `pan machines update`.');
      },
    });
    expect((await socksConnect(await socks.portFor('env-lap', 'default'), 'localhost', 3000)).reply).toBe(0x01);
    expect(socks.failureFor('env-lap', 'localhost', 3000)?.message).toContain('pan machines update');
  });
});

describe('WarmTunnelPool', () => {
  const fakeTunnel = () => Object.assign(new EventEmitter(), { readyState: 1, close: vi.fn() });

  it('never holds more than 2 tunnels and closes an idle one after 30 s', async () => {
    vi.useFakeTimers();
    const opened: Array<ReturnType<typeof fakeTunnel>> = [];
    const pool = new WarmTunnelPool(async () => {
      const tunnel = fakeTunnel();
      opened.push(tunnel);
      return tunnel;
    });
    pool.refill();
    await vi.advanceTimersByTimeAsync(0);
    expect(pool.size).toBe(0);
    expect(pool.take()).toBeNull();
    pool.refill();
    pool.refill();
    await vi.advanceTimersByTimeAsync(0);
    expect(pool.size).toBe(2);
    expect(opened).toHaveLength(2);
    const taken = pool.take();
    expect(taken).toBe(opened[0]);
    pool.refill();
    await vi.advanceTimersByTimeAsync(0);
    expect(pool.size).toBe(2);
    expect(opened).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(WARM_TUNNEL_IDLE_MS);
    expect(pool.size).toBe(0);
    expect(opened[1]!.close).toHaveBeenCalled();
    expect(opened[2]!.close).toHaveBeenCalled();
    expect(opened[0]!.close).not.toHaveBeenCalled();
  });
});
