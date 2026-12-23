/**
 * PAN-5754 WI-20 (D-10): connections owned by an isolated process tree are not trusted
 * local callers. Unit cases use a fake /proc; the gate cases register this test process
 * as an isolation root and connect over real loopback TCP, so the real /proc decides.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { Agent as HttpAgent, request as httpRequest, createServer } from 'node:http';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';

import { Context, Effect, Exit, Layer, Scope } from 'effect';
import { HttpRouter, HttpServer } from 'effect/unstable/http';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import type { ProcFs } from '../../../lib/agent-isolation/roots.js';

const originalHome = process.env.OVERDECK_HOME;
const home = mkdtempSync(join(tmpdir(), 'pan-5754-peer-'));
process.env.OVERDECK_HOME = home;

const { procStartTime, readLiveRoots } = await import('../../../lib/agent-isolation/roots.js');
const { canonicalIp, findConnectionInode, isSocketMarkedIsolated, markIsolatedPeer, parseProcAddress, resolveIsolatedPeer } = await import('../isolated-peer.js');

/** A fake /proc and roots dir held in a map; records every read. */
function fakeFs(files: Record<string, string>, links: Record<string, string> = {}): ProcFs & { reads: string[]; unlinked: string[] } {
  const reads: string[] = [];
  const unlinked: string[] = [];
  const dirs = new Map<string, Set<string>>();
  for (const path of [...Object.keys(files), ...Object.keys(links)]) {
    const parts = path.split('/');
    for (let index = 1; index < parts.length; index++) {
      const dir = parts.slice(0, index).join('/') || '/';
      if (!dirs.has(dir)) dirs.set(dir, new Set());
      dirs.get(dir)!.add(parts[index]!);
    }
  }
  const missing = (path: string) => Object.assign(new Error(`ENOENT ${path}`), { code: 'ENOENT' });
  return {
    reads,
    unlinked,
    procRoot: '/proc',
    rootsDir: () => '/home/isolation/roots',
    readFile: async (path) => {
      reads.push(path);
      if (path in files) return files[path]!;
      throw missing(path);
    },
    readdir: async (path) => {
      reads.push(path);
      const entries = dirs.get(path);
      if (!entries) throw missing(path);
      return [...entries];
    },
    readlink: async (path) => {
      reads.push(path);
      if (path in links) return links[path]!;
      throw missing(path);
    },
    unlink: async (path) => {
      unlinked.push(path);
    },
  };
}

const stat = (pid: number, start: string) => `${pid} (bash (x) y) S 1 ${pid} ${pid} 0 -1 4194560 1 0 0 0 0 0 0 0 20 0 1 0 ${start} 1000 100`;
// Client 127.0.0.1:40000 -> server 127.0.0.1:3011, inode 777; the server end has inode 778.
const TCP = [
  '  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode',
  '   0: 0100007F:9C40 0100007F:0BC3 01 00000000:00000000 00:00000000 00000000  1000        0 777 1 0',
  '   1: 0100007F:0BC3 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1000        0 778 1 0',
].join('\n');
const CONN = { remoteAddress: '127.0.0.1', remotePort: 40000, localAddress: '127.0.0.1', localPort: 3011 };

function procTree(ownerPid: number): ProcFs & { reads: string[]; unlinked: string[] } {
  return fakeFs({
    '/home/isolation/roots/agent-pan-1.json': JSON.stringify({ pid: 100, startTime: 5000 }),
    '/proc/100/stat': stat(100, '5000'),
    '/proc/net/tcp': TCP,
    '/proc/100/task/100/children': '200',
    '/proc/200/task/200/children': '300',
    '/proc/300/task/300/children': '',
    '/proc/900/task/900/children': '',
  }, {
    [`/proc/${ownerPid}/fd/3`]: 'socket:[777]',
    '/proc/100/fd/0': '/dev/null',
  });
}

describe('peer rule (fake /proc)', () => {
  it('parses IPv4 and IPv4-mapped tcp6 addresses', () => {
    expect(parseProcAddress('0100007F:0BC3')).toEqual({ ip: '127.0.0.1', port: 3011 });
    expect(parseProcAddress('0000000000000000FFFF00000100007F:9C40')).toEqual({ ip: '127.0.0.1', port: 40000 });
    expect(parseProcAddress('00000000000000000000000001000000:0BC3')).toEqual({ ip: '::1', port: 3011 });
  });

  it('finds the client-side inode of a connection', async () => {
    expect(await findConnectionInode(CONN, procTree(300))).toBe('777');
    expect(await findConnectionInode({ ...CONN, remoteAddress: '::ffff:127.0.0.1' }, procTree(300))).toBe('777');
  });

  it('gives each IPv6 address one spelling (PAN-7048 F1)', () => {
    expect(canonicalIp('fd00:0:0:0:0:0:0:1')).toBe('fd00::1');
    expect(canonicalIp('fd00::1')).toBe('fd00::1');
    expect(canonicalIp('fe80::1%eth0')).toBe('fe80::1');
    expect(canonicalIp('::ffff:7f00:1')).toBe('127.0.0.1');
    expect(canonicalIp('::ffff:127.0.0.1')).toBe('127.0.0.1');
    expect(canonicalIp('127.0.0.1')).toBe('127.0.0.1');
    expect(canonicalIp('not-an-ip')).toBe('not-an-ip');
  });

  it('finds the client-side inode of an IPv6 connection whatever spelling Node and /proc use (PAN-7048 F1)', async () => {
    // Client port 40000 (9C40) -> server port 3011 (0BC3), the same address on both ends. This fails
    // on the old code: its canonicalIp and parseProcAddress disagree on the spelling of every row here.
    const row = (ipHex: string, inode: string) => `   0: ${ipHex}:9C40 ${ipHex}:0BC3 01 00000000:00000000 00:00000000 00000000  1000        0 ${inode} 1 0`;
    const tcp6 = [
      TCP.split('\n')[0]!,
      row('000000FD000000000000000001000000', '811'), // fd00::1
      row('B80D0120010000000000000001000000', '813'), // 2001:db8:0:1::1
      row('000080FE00000000AD7BD29485637238', '815'), // fe80::94d2:7bad:3872:6385
    ].join('\n');
    const fs = fakeFs({ '/proc/net/tcp6': tcp6 });
    const conn = (address: string) => ({ remoteAddress: address, remotePort: 40000, localAddress: address, localPort: 3011 });
    expect(await findConnectionInode(conn('fd00::1'), fs)).toBe('811');
    expect(await findConnectionInode(conn('2001:db8:0:1::1'), fs)).toBe('813');
    expect(await findConnectionInode(conn('fe80::94d2:7bad:3872:6385%enp5s0'), fs)).toBe('815');
  });

  it('finds the owner when address translation rewrote the source address, and prefers an exact match (PAN-7023)', async () => {
    // 172.21.0.1:40000 -> 172.21.0.1:3011 in the client's table; the server sees 192.168.1.64:40000.
    const translated = `${TCP}\n   2: 010015AC:9C40 010015AC:0BC3 01 00000000:00000000 00:00000000 00000000  1000        0 779 1 0`;
    const seen = { remoteAddress: '192.168.1.64', remotePort: 40000, localAddress: '172.21.0.1', localPort: 3011 };
    expect(await findConnectionInode(seen, fakeFs({ '/proc/net/tcp': translated }))).toBe('779');
    expect(await findConnectionInode({ ...seen, remotePort: 40001 }, fakeFs({ '/proc/net/tcp': translated }))).toBeNull();
    const exact = `${translated}\n   3: 4001A8C0:9C40 010015AC:0BC3 01 00000000:00000000 00:00000000 00000000  1000        0 780 1 0`;
    expect(await findConnectionInode(seen, fakeFs({ '/proc/net/tcp': exact }))).toBe('780');
  });

  it('marks a connection owned by a descendant of a live root', async () => {
    expect(await resolveIsolatedPeer(CONN, procTree(300))).toBe(true);
  });

  it('does not mark a connection owned by an unrelated pid', async () => {
    expect(await resolveIsolatedPeer(CONN, procTree(900))).toBe(false);
  });

  it('ignores and deletes a root whose start time differs, and reads no /proc with no live roots', async () => {
    const fs = fakeFs({
      '/home/isolation/roots/agent-pan-1.json': JSON.stringify({ pid: 100, startTime: 4999 }),
      '/proc/100/stat': stat(100, '5000'),
      '/proc/net/tcp': TCP,
    });
    expect(await readLiveRoots(fs)).toEqual([]);
    expect(fs.unlinked).toEqual(['/home/isolation/roots/agent-pan-1.json']);
    const empty = fakeFs({ '/proc/net/tcp': TCP });
    expect(await resolveIsolatedPeer(CONN, empty)).toBe(false);
    expect(empty.reads.filter((path) => path.startsWith('/proc'))).toEqual([]);
  });

  it('marks the connection isolated when the lookup fails, so it needs a credential (fail closed)', async () => {
    const unreadable = fakeFs({
      '/home/isolation/roots/agent-pan-1.json': JSON.stringify({ pid: 100, startTime: 5000 }),
      '/proc/100/stat': stat(100, '5000'),
    });
    await expect(resolveIsolatedPeer(CONN, unreadable)).rejects.toThrow(/proc\/net\/tcp/);
    const socket = { ...CONN };
    expect(await markIsolatedPeer(socket, unreadable)).toBe(true);
    expect(isSocketMarkedIsolated(socket)).toBe(true);
  });

  it('reads the start time after the last parenthesis of the command name', () => {
    expect(procStartTime(stat(1, '4242'))).toBe('4242');
  });
});

describe('peer rule at the gate (real /proc, this process as a registered root)', () => {
  let scope: Scope.Closeable;
  let port: number;
  let setIsolationEnabled: (value: boolean | null) => void;

  function post(path: string, headers: Record<string, string> = {}, agent: HttpAgent | false = false): Promise<number> {
    return new Promise((resolve, reject) => {
      const req = httpRequest({ host: '127.0.0.1', port, path, method: 'POST', agent, headers: { 'content-type': 'application/json', origin: 'http://localhost:3011', ...headers } }, (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      });
      req.on('error', reject);
      req.end('{}');
    });
  }

  function get(path: string, agent: HttpAgent | false = false, targetPort = port, headers: Record<string, string> = {}, host = '127.0.0.1', localAddress?: string): Promise<{ status: number; body: string }> {
    return new Promise((resolve, reject) => {
      const req = httpRequest({ host, port: targetPort, path, method: 'GET', agent, headers, localAddress }, (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk: string) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode ?? 0, body }));
      });
      req.on('error', reject);
      req.end();
    });
  }

  beforeAll(async () => {
    writeFileSync(join(home, 'internal-token'), 'c3'.repeat(32), { mode: 0o600 });
    const { _resetInternalTokenCacheForTests } = await import('../../../lib/internal-token.js');
    const { _resetDashboardSessionTokenForTests } = await import('../routes/dashboard-auth.js');
    _resetInternalTokenCacheForTests();
    _resetDashboardSessionTokenForTests();
    // PAN-6136: pin the isolation switch on, whatever config.yaml says, so the peer rule runs.
    setIsolationEnabled = (await import('../../../lib/agent-isolation/config.js'))._setAgentIsolationEnabledForTests;
    setIsolationEnabled(true);
    const { remoteRequestGateLayer } = await import('../remote-request-gate.js');
    const { dashboardSessionRouteLayer } = await import('../routes/dashboard-session.js');
    const { jsonResponse } = await import('../http-helpers.js');
    const routes = Layer.mergeAll(
      remoteRequestGateLayer,
      dashboardSessionRouteLayer,
      HttpRouter.add('POST', '/api/agents/:id/lifecycle', Effect.succeed(jsonResponse({ reached: true }))),
      HttpRouter.add('GET', '/api/health', Effect.succeed(jsonResponse({ status: 'ok' }))),
      HttpRouter.add('GET', '/events/stream', Effect.succeed(jsonResponse({ stream: true }))),
    );
    const serverLayer = (await import('@effect/platform-node/NodeHttpServer')).layer(() => createServer(), { host: '0.0.0.0', port: 0 });
    scope = await Effect.runPromise(Scope.make());
    const context = await Effect.runPromise(Layer.build(HttpRouter.serve(routes, { disableLogger: true }).pipe(Layer.provideMerge(serverLayer))).pipe(Effect.provideService(Scope.Scope, scope)));
    const address = Context.get(context, HttpServer.HttpServer).address;
    if (address._tag !== 'TcpAddress') throw new Error('expected a TCP address');
    port = address.port;
  });

  afterAll(async () => {
    await Effect.runPromise(Scope.close(scope, Exit.void));
    setIsolationEnabled(null);
    if (originalHome === undefined) delete process.env.OVERDECK_HOME;
    else process.env.OVERDECK_HOME = originalHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('mints as before when no root is registered', async () => {
    expect(await post('/api/dashboard/session')).toBe(200);
  });

  it('refuses the mint with 401 for a connection owned by a registered isolated tree, and keeps the PTY lifecycle exception', async () => {
    const rootsDir = join(home, 'isolation', 'roots');
    mkdirSync(rootsDir, { recursive: true });
    const startTime = procStartTime(readFileSync('/proc/self/stat', 'utf8'));
    writeFileSync(join(rootsDir, 'agent-test.json'), JSON.stringify({ pid: process.pid, startTime: Number(startTime) }));

    expect(await post('/api/dashboard/session')).toBe(401);
    expect(await post('/api/agents/agent-test/lifecycle', { 'x-overdeck-pty-token': 'pty-secret' })).toBe(200);
    expect(await post('/api/agents/agent-test/lifecycle')).toBe(401);
  });

  it('mints for a registered isolated tree when the isolation switch is off', async () => {
    setIsolationEnabled(false);
    try {
      expect(await post('/api/dashboard/session')).toBe(200);
    } finally {
      setIsolationEnabled(true);
    }
    expect(await post('/api/dashboard/session')).toBe(401);
  });

  it('fences the event stream for a registered isolated tree that presents the shared events token (PAN-7023)', async () => {
    const before = process.env.OVERDECK_EVENTS_TOKEN;
    const shared = ['shared', 'events', 'token'].join('-');
    process.env.OVERDECK_EVENTS_TOKEN = shared;
    // Loopback, and this machine's own addresses: an isolated agent can connect to either.
    const own = Object.values(networkInterfaces()).flatMap((entries) => entries ?? []).filter((entry) => entry.family === 'IPv4').map((entry) => entry.address);
    expect(own).toContain('127.0.0.1');
    const stream = (host = '127.0.0.1') => get('/events/stream', false, port, { authorization: `Bearer ${shared}` }, host);
    try {
      const refused = await stream();
      expect(refused.status).toBe(403);
      expect(JSON.parse(refused.body)).toMatchObject({ code: 'isolated-fenced' });
      for (const host of own) expect((await stream(host)).status, host).toBe(403);
      // PAN-7048: 127.0.0.2 is also this machine's own address, not just the literal 127.0.0.1.
      const fromOtherLoopback = await get('/events/stream', false, port, { authorization: `Bearer ${shared}` }, '127.0.0.1', '127.0.0.2');
      expect(fromOtherLoopback.status).toBe(403);
      setIsolationEnabled(false);
      for (const host of own) expect((await stream(host)).status, host).toBe(200);
      expect((await get('/events/stream', false, port, { authorization: `Bearer ${shared}` }, '127.0.0.1', '127.0.0.2')).status).toBe(200);
    } finally {
      setIsolationEnabled(true);
      if (before === undefined) delete process.env.OVERDECK_EVENTS_TOKEN;
      else process.env.OVERDECK_EVENTS_TOKEN = before;
    }
  });

  it('refuses the mint on a keep-alive connection that first called the health probe', async () => {
    const agent = new HttpAgent({ keepAlive: true, maxSockets: 1 });
    try {
      expect((await get('/api/health', agent)).status).toBe(200);
      expect(await post('/api/dashboard/session', {}, agent)).toBe(401);
    } finally {
      agent.destroy();
    }
  });

  it('judges the wake host by the peer rule even for /api/health', async () => {
    const { isTrustedLocalNodeRequestAsync } = await import('../routes/dashboard-auth.js');
    const wakeHost = createServer((req, res) => {
      void isTrustedLocalNodeRequestAsync(req).then((trusted) => res.end(String(trusted)), () => res.end('error'));
    });
    await new Promise<void>((resolve) => wakeHost.listen(0, '127.0.0.1', resolve));
    try {
      const address = wakeHost.address();
      if (address === null || typeof address === 'string') throw new Error('expected a TCP address');
      expect((await get('/api/health', false, address.port)).body).toBe('false');
    } finally {
      await new Promise<void>((resolve) => wakeHost.close(() => resolve()));
    }
  });
});
