/**
 * PAN-5492 W-15: the MCP relay service. A fake control socket, an injected account and
 * ticket source, and fake timers (setImmediate and nextTick stay real, so the in-memory
 * TLS handshake in the delivery tests can run). Nothing dials the real relay or account.
 */
import { EventEmitter } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { duplexPair, type Duplex } from 'node:stream';
import tls from 'node:tls';

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { makeTestCa, type IssuedCert, type TestCa } from '../../../../services/mcp-relay/test-support/test-ca.ts';
import type { McpRelayEabResult, McpRelayTicketResult } from '../../../lib/account/client.js';
import type { AccountRecord } from '../../../lib/account/store.js';
import { invalidatePublicMcpConfig, publicMcpRelayHostname } from '../../../lib/mcp/public-mcp.js';
import { savePublicMcpRelay } from '../../../lib/mcp/public-mcp-write.js';
import type { RelayCertificatesFactory, RelayCertificateStatus } from '../../../lib/mcp/relay/cert-manager.js';
import type { RelayCertificateSlot } from '../../../lib/mcp/relay/tls-ingress.js';
import type { RelayControlSocket } from '../../../lib/mcp/relay/tunnel-client.js';
import { isRelaySocket, relayTagOf } from '../public-ingress.js';
import {
  applyMcpRelayConfig,
  getMcpRelayCertificateStatus,
  getMcpRelayTunnelStatus,
  type McpRelayServiceDeps,
  relayCertificateSlot,
  restartMcpRelayTunnel,
  startMcpRelayTunnel,
  stopMcpRelayTunnel,
} from '../services/mcp-relay-service.js';

const HOST = 'abcdefghijk2.mcp.overdeck.ai';
const HOST_B = 'bcdefghijkl2.mcp.overdeck.ai';
const SECRET_TICKET = 'ticket-secret-do-not-log';
const ACCOUNT: AccountRecord = {
  v: 1, baseUrl: 'https://account.test', accessToken: `odd_${'a'.repeat(64)}`, deviceId: 'device-1',
  label: 'desk', githubLogin: null, githubId: null, signedInAt: '2026-12-03T00:00:00Z',
};

class FakeSocket extends EventEmitter {
  readonly send = vi.fn<(data: string) => void>();
  readonly close = vi.fn<(code?: number) => void>();
  readonly terminate = vi.fn<() => void>();
  readonly ping = vi.fn<() => void>();

  frame(value: unknown): void {
    this.emit('message', Buffer.from(JSON.stringify(value)), false);
  }
}

const originalHome = process.env.OVERDECK_HOME;
let home: string;
let ca: TestCa;
let servingCert: IssuedCert;
let sockets: FakeSocket[];
let relaySides: Duplex[];
let warn: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  ca = await makeTestCa();
  servingCert = await ca.issue([HOST]);
});

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  home = await mkdtemp(join(tmpdir(), 'pan-5492-relay-service-'));
  process.env.OVERDECK_HOME = home;
  invalidatePublicMcpConfig();
  sockets = [];
  relaySides = [];
  warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
});

afterEach(async () => {
  stopMcpRelayTunnel();
  relayCertificateSlot.setServing(null);
  vi.useRealTimers();
  warn.mockRestore();
  invalidatePublicMcpConfig();
  if (originalHome === undefined) delete process.env.OVERDECK_HOME;
  else process.env.OVERDECK_HOME = originalHome;
  await rm(home, { recursive: true, force: true });
});

async function setRelay(on: boolean, hostname = HOST, shared = false): Promise<void> {
  await writeFile(
    join(home, 'config.yaml'),
    `mcp:\n  public:\n    enabled: true\n    relay:\n      enabled: ${on}\n      hostname: ${hostname}\n      shared: ${shared}\n`,
  );
  invalidatePublicMcpConfig();
}

function deps(overrides: Partial<McpRelayServiceDeps> = {}): Partial<McpRelayServiceDeps> {
  return {
    readAccount: async () => ACCOUNT,
    fetchTicket: vi.fn(async (): Promise<McpRelayTicketResult> => ({ ok: true, ticket: SECRET_TICKET, hostname: HOST, expiresAt: Date.now() + 600_000 })),
    connect: () => {
      const socket = new FakeSocket();
      sockets.push(socket);
      return socket as unknown as RelayControlSocket;
    },
    openStream: async () => {
      const [relaySide, clientSide] = duplexPair();
      relaySides.push(clientSide);
      return relaySide;
    },
    deliverHttpSocket: vi.fn(() => true),
    env: {},
    random: () => 0.5,
    ...overrides,
  };
}

const flush = () => vi.advanceTimersByTimeAsync(0);

async function online(d: Partial<McpRelayServiceDeps>, hostname = HOST): Promise<FakeSocket> {
  await startMcpRelayTunnel(d);
  await flush();
  const socket = sockets.at(-1)!;
  socket.emit('open');
  socket.frame({ type: 'ready', hostname });
  return socket;
}

/** Open one relayed stream and complete a TLS handshake through it; resolves with the delivered socket. */
async function relayedSocket(
  socket: FakeSocket,
  deliverHttpSocket: ReturnType<typeof vi.fn>,
  via?: 'gateway',
): Promise<tls.TLSSocket> {
  const delivered = new Promise<tls.TLSSocket>((resolve) => {
    deliverHttpSocket.mockImplementation((s: tls.TLSSocket) => {
      resolve(s);
      return true;
    });
  });
  socket.frame({ type: 'open', streamId: '0'.repeat(31) + '1', clientIp: '198.51.100.7', clientPort: 40000, ...(via ? { via } : {}) });
  await flush();
  const client = tls.connect({ socket: relaySides.at(-1)!, servername: HOST, ca: ca.caPem, ALPNProtocols: ['http/1.1'] });
  client.on('error', () => undefined);
  return delivered;
}

describe('mcp-relay-service', () => {
  it('stays off and fetches no ticket while the relay is off', async () => {
    await setRelay(false);
    const d = deps();
    await startMcpRelayTunnel(d);
    await flush();
    expect(getMcpRelayTunnelStatus()).toEqual({ state: 'off', error: null, hostname: HOST, hasCertificate: false, gatewayAvailable: false });
    expect(d.fetchTicket).not.toHaveBeenCalled();
    expect(sockets).toHaveLength(0);
  });

  it('reports signed_out without an account and account_unreadable for a broken one', async () => {
    await setRelay(true);
    await startMcpRelayTunnel(deps({ readAccount: async () => null }));
    expect(getMcpRelayTunnelStatus().error?.code).toBe('signed_out');
    stopMcpRelayTunnel();
    await startMcpRelayTunnel(deps({ readAccount: async () => { throw new Error('bad json'); } }));
    expect(getMcpRelayTunnelStatus().state).toBe('error');
    expect(getMcpRelayTunnelStatus().error?.code).toBe('account_unreadable');
  });

  it('reports bad_relay_url for an invalid OVERDECK_MCP_RELAY_URL without connecting', async () => {
    await setRelay(true);
    await startMcpRelayTunnel(deps({ env: { OVERDECK_MCP_RELAY_URL: 'ws://relay.example' } }));
    expect(getMcpRelayTunnelStatus().error?.code).toBe('bad_relay_url');
    expect(sockets).toHaveLength(0);
  });

  it('fetches tickets with the account, goes online, and reports the certificate slot', async () => {
    await setRelay(true);
    const d = deps();
    await online(d);
    expect(d.fetchTicket).toHaveBeenCalledWith(ACCOUNT.baseUrl, ACCOUNT.accessToken);
    expect(getMcpRelayTunnelStatus()).toEqual({ state: 'online', error: null, hostname: HOST, hasCertificate: false, gatewayAvailable: false });
    relayCertificateSlot.setServing(tls.createSecureContext({ key: servingCert.keyPem, cert: servingCert.certPem }));
    expect(getMcpRelayTunnelStatus().hasCertificate).toBe(true);
    expect(JSON.stringify(getMcpRelayTunnelStatus())).not.toContain(SECRET_TICKET);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(SECRET_TICKET);
  });

  it('marks and delivers a relayed socket, and destroys it on stop', async () => {
    await setRelay(true);
    relayCertificateSlot.setServing(tls.createSecureContext({ key: servingCert.keyPem, cert: servingCert.certPem }));
    const deliverHttpSocket = vi.fn(() => true);
    const socket = await online(deps({ deliverHttpSocket }));
    const delivered = await relayedSocket(socket, deliverHttpSocket);
    expect(isRelaySocket(delivered)).toBe(true);
    expect(deliverHttpSocket).toHaveBeenCalledTimes(1);
    expect(delivered.destroyed).toBe(false);
    stopMcpRelayTunnel();
    expect(delivered.destroyed).toBe(true);
    expect(getMcpRelayTunnelStatus().state).toBe('off');
  });

  it('destroys a relayed socket when no HTTP listener takes it', async () => {
    await setRelay(true);
    relayCertificateSlot.setServing(tls.createSecureContext({ key: servingCert.keyPem, cert: servingCert.certPem }));
    const deliverHttpSocket = vi.fn(() => false);
    const socket = await online(deps({ deliverHttpSocket }));
    let resolveDelivered!: (s: tls.TLSSocket) => void;
    const delivered = new Promise<tls.TLSSocket>((resolve) => { resolveDelivered = resolve; });
    deliverHttpSocket.mockImplementation((s: Duplex) => {
      resolveDelivered(s as tls.TLSSocket);
      return false;
    });
    socket.frame({ type: 'open', streamId: '0'.repeat(31) + '2', clientIp: '198.51.100.7', clientPort: 40000 });
    await flush();
    const client = tls.connect({ socket: relaySides.at(-1)!, servername: HOST, ca: ca.caPem, ALPNProtocols: ['http/1.1'] });
    client.on('error', () => undefined);
    const relayed = await delivered;
    expect(isRelaySocket(relayed)).toBe(true);
    expect(relayed.destroyed).toBe(true);
  });

  it('picks up a new hostname on restart', async () => {
    await setRelay(true);
    // The account service issues tickets for whatever hostname is configured.
    const fetchTicket = vi.fn(async (): Promise<McpRelayTicketResult> => ({
      ok: true, ticket: SECRET_TICKET, hostname: publicMcpRelayHostname() ?? '', expiresAt: Date.now() + 600_000,
    }));
    const first = await online(deps({ fetchTicket }));
    await setRelay(true, HOST_B);
    await restartMcpRelayTunnel();
    await flush();
    expect(first.close).toHaveBeenCalledWith(1000);
    const second = sockets.at(-1)!;
    expect(second).not.toBe(first);
    second.emit('open');
    // A client still configured for the old hostname would stop with hostname_mismatch here.
    second.frame({ type: 'ready', hostname: HOST_B });
    expect(getMcpRelayTunnelStatus()).toEqual({ state: 'online', error: null, hostname: HOST_B, hasCertificate: false, gatewayAvailable: false });
  });

  describe('certificate manager wiring (PAN-5493)', () => {
    const FAKE_STATUS: RelayCertificateStatus = {
      state: 'waiting', expiresAt: null, nextAttemptAt: '2026-12-03T14:00:00.000Z', error: { code: 'order_failed', message: 'dns' },
    };
    const NONE: RelayCertificateStatus = { state: 'none', expiresAt: null, nextAttemptAt: null, error: null };

    interface FakeCertificates {
      opts: Parameters<RelayCertificatesFactory>[0];
      start: ReturnType<typeof vi.fn>;
      check: ReturnType<typeof vi.fn>;
      stop: ReturnType<typeof vi.fn>;
    }

    function fakeFactory(): { factory: RelayCertificatesFactory; made: FakeCertificates[] } {
      const made: FakeCertificates[] = [];
      const factory: RelayCertificatesFactory = (opts) => {
        const fake = { opts, start: vi.fn(async () => {}), check: vi.fn(async () => {}), stop: vi.fn() };
        made.push(fake);
        return { start: fake.start, check: fake.check, stop: fake.stop, status: () => FAKE_STATUS };
      };
      return { factory, made };
    }

    it('creates the manager with the hostname and slot, and checks once the tunnel is online', async () => {
      await setRelay(true);
      const { factory, made } = fakeFactory();
      await startMcpRelayTunnel(deps({ certificates: factory }));
      await flush();

      expect(made).toHaveLength(1);
      const fake = made[0]!;
      expect(fake.opts.hostname).toBe(HOST);
      expect(fake.opts.slot).toBe(relayCertificateSlot);
      expect(fake.start).toHaveBeenCalledTimes(1);
      expect(fake.opts.isTunnelOnline()).toBe(false);
      expect(fake.check).not.toHaveBeenCalled();

      const socket = sockets.at(-1)!;
      socket.emit('open');
      socket.frame({ type: 'ready', hostname: HOST });
      expect(fake.opts.isTunnelOnline()).toBe(true);
      expect(fake.check).toHaveBeenCalledTimes(1);
      expect(getMcpRelayCertificateStatus()).toEqual(FAKE_STATUS);
    });

    it('stops the manager on stop and reports none afterwards', async () => {
      await setRelay(true);
      const { factory, made } = fakeFactory();
      await online(deps({ certificates: factory }));

      stopMcpRelayTunnel();

      expect(made[0]!.stop).toHaveBeenCalledTimes(1);
      expect(getMcpRelayCertificateStatus()).toEqual(NONE);
    });

    it('stops the first manager and creates one for the new hostname on restart', async () => {
      await setRelay(true);
      const { factory, made } = fakeFactory();
      const fetchTicket = vi.fn(async (): Promise<McpRelayTicketResult> => ({
        ok: true, ticket: SECRET_TICKET, hostname: publicMcpRelayHostname() ?? '', expiresAt: Date.now() + 600_000,
      }));
      await online(deps({ fetchTicket, certificates: factory }));
      await setRelay(true, HOST_B);

      await restartMcpRelayTunnel();
      await flush();

      expect(made).toHaveLength(2);
      expect(made[0]!.stop).toHaveBeenCalledTimes(1);
      expect(made[1]!.opts.hostname).toBe(HOST_B);
      expect(made[1]!.start).toHaveBeenCalledTimes(1);
    });

    it('hands the factory a fetchEab that asks the signed-in account for a GTS EAB key (PAN-5495)', async () => {
      await setRelay(true);
      const { factory, made } = fakeFactory();
      const fetchEab = vi.fn(async (): Promise<McpRelayEabResult> => ({ ok: true, keyId: 'kid-1', hmacKey: 'mac-key' }));
      await startMcpRelayTunnel(deps({ certificates: factory, fetchEab }));
      await flush();

      expect(await made[0]!.opts.fetchEab()).toEqual({ ok: true, keyId: 'kid-1', hmacKey: 'mac-key' });
      expect(fetchEab).toHaveBeenCalledWith(ACCOUNT.baseUrl, ACCOUNT.accessToken);
    });

    it('answers signed_out from fetchEab without calling the account when signed out (PAN-5495)', async () => {
      await setRelay(true);
      const { factory, made } = fakeFactory();
      const fetchEab = vi.fn(async (): Promise<McpRelayEabResult> => ({ ok: true, keyId: 'kid-1', hmacKey: 'mac-key' }));
      let signedIn = true;
      await startMcpRelayTunnel(deps({ certificates: factory, fetchEab, readAccount: async () => (signedIn ? ACCOUNT : null) }));
      await flush();

      signedIn = false;
      expect(await made[0]!.opts.fetchEab()).toEqual({ ok: false, kind: 'unauthorized', error: 'signed_out' });
      expect(fetchEab).not.toHaveBeenCalled();
    });

    it('orders nothing and reports none without a certificates factory', async () => {
      await setRelay(true);
      await online(deps());

      expect(getMcpRelayTunnelStatus().state).toBe('online');
      expect(relayCertificateSlot.serving()).toBeNull();
      expect(getMcpRelayCertificateStatus()).toEqual(NONE);
    });
  });

  describe('Certificate Transparency watch wiring (PAN-5496)', () => {
    function fakeWatchFactory() {
      const made: { start: ReturnType<typeof vi.fn>; stop: ReturnType<typeof vi.fn> }[] = [];
      const factory = vi.fn((_opts: { hostname: string }) => {
        const handle = { start: vi.fn(), stop: vi.fn() };
        made.push(handle);
        return handle;
      });
      return { factory, made };
    }

    it('creates the watch with the hostname and starts it once', async () => {
      await setRelay(true);
      const { factory, made } = fakeWatchFactory();
      await startMcpRelayTunnel(deps({ ctWatch: factory }));
      await flush();

      expect(factory).toHaveBeenCalledTimes(1);
      expect(factory).toHaveBeenCalledWith({ hostname: HOST });
      expect(made[0]!.start).toHaveBeenCalledTimes(1);
    });

    it('stops the watch on stop', async () => {
      await setRelay(true);
      const { factory, made } = fakeWatchFactory();
      await online(deps({ ctWatch: factory }));

      stopMcpRelayTunnel();

      expect(made[0]!.stop).toHaveBeenCalledTimes(1);
    });

    it('stops the old watch and creates one for the new hostname on restart', async () => {
      await setRelay(true);
      const { factory, made } = fakeWatchFactory();
      await online(deps({ ctWatch: factory }));
      await setRelay(true, HOST_B);

      await restartMcpRelayTunnel();
      await flush();

      expect(made[0]!.stop).toHaveBeenCalledTimes(1);
      expect(factory).toHaveBeenCalledTimes(2);
      expect(factory).toHaveBeenLastCalledWith({ hostname: HOST_B });
      expect(made[1]!.start).toHaveBeenCalledTimes(1);
    });

    it('creates no watch while the relay is closed', async () => {
      await setRelay(false);
      const { factory } = fakeWatchFactory();
      await startMcpRelayTunnel(deps({ ctWatch: factory }));
      await flush();

      expect(factory).not.toHaveBeenCalled();
    });
  });

  describe('applyMcpRelayConfig (PAN-5494)', () => {
    const noCertificates: RelayCertificatesFactory = () => ({
      start: async () => {}, check: async () => {}, stop: () => {},
      status: () => ({ state: 'none', expiresAt: null, nextAttemptAt: null, error: null }),
    });

    it('resolves false and starts nothing when no start has run', async () => {
      // Module state outlives a test, so a fresh module instance stands for "no prior start".
      vi.resetModules();
      const fresh = await import('../services/mcp-relay-service.js');
      await setRelay(true);

      await expect(fresh.applyMcpRelayConfig()).resolves.toBe(false);
      await flush();

      expect(fresh.getMcpRelayTunnelStatus().state).toBe('off');
      expect(sockets).toHaveLength(0);
    });

    it('restarts with the saved deps and connects once the relay is enabled', async () => {
      await setRelay(false);
      const connect = vi.fn(deps().connect!);
      await startMcpRelayTunnel(deps({ connect, certificates: noCertificates }));
      await flush();
      expect(connect).not.toHaveBeenCalled();

      await savePublicMcpRelay({ enabled: true, hostname: HOST });
      await expect(applyMcpRelayConfig()).resolves.toBe(true);
      await flush();

      expect(connect).toHaveBeenCalledTimes(1);
    });

    it('resolves false and starts no tunnel after a start without a certificates factory', async () => {
      await setRelay(false);
      const connect = vi.fn(deps().connect!);
      await startMcpRelayTunnel(deps({ connect }));
      await setRelay(true);

      await expect(applyMcpRelayConfig()).resolves.toBe(false);
      await flush();

      expect(connect).not.toHaveBeenCalled();
      expect(getMcpRelayTunnelStatus().state).toBe('off');
    });
  });
});

describe('mcp-relay-service shared address (PAN-6240)', () => {
  const IDENTITY = { v: 1 as const, environmentId: '0123abcd-0000-4000-8000-000000000000', label: 'Ed desk', createdAt: '2026-12-06T00:00:00Z' };
  const hello = (socket: FakeSocket) => JSON.parse(socket.send.mock.calls[0]![0]) as Record<string, unknown>;

  it('declares the machine label in hello while the shared switch is on', async () => {
    await setRelay(true, HOST, true);
    const socket = await online(deps({ environmentIdentity: async () => IDENTITY }));
    expect(hello(socket)).toEqual({ type: 'hello', v: 1, ticket: SECRET_TICKET, shared: { label: 'Ed desk' } });
  });

  it('sends no shared key while the shared switch is off and never reads the identity', async () => {
    await setRelay(true);
    const identity = vi.fn(async () => IDENTITY);
    const socket = await online(deps({ environmentIdentity: identity }));
    expect('shared' in hello(socket)).toBe(false);
    expect(identity).not.toHaveBeenCalled();
  });

  it('sends no shared key and warns once when the identity cannot be read', async () => {
    await setRelay(true, HOST, true);
    const socket = await online(deps({ environmentIdentity: async () => { throw new Error('unreadable'); } }));
    expect('shared' in hello(socket)).toBe(false);
    socket.emit('close', 1006);
    await vi.advanceTimersByTimeAsync(1_000);
    sockets.at(-1)!.emit('open');
    expect('shared' in hello(sockets.at(-1)!)).toBe(false);
    expect(warn.mock.calls.filter(([line]) => line === '[mcp-relay] shared label unavailable')).toHaveLength(1);
  });

  it('reports gatewayAvailable while online after a ready with gateway true, and false after a disconnect', async () => {
    await setRelay(true);
    await startMcpRelayTunnel(deps());
    await flush();
    const socket = sockets.at(-1)!;
    socket.emit('open');
    socket.frame({ type: 'ready', hostname: HOST, gateway: true });
    expect(getMcpRelayTunnelStatus().gatewayAvailable).toBe(true);
    socket.emit('close', 1006);
    expect(getMcpRelayTunnelStatus().gatewayAvailable).toBe(false);
    stopMcpRelayTunnel();
    expect(getMcpRelayTunnelStatus().gatewayAvailable).toBe(false);
  });
});

describe('mcp-relay-service gateway streams (PAN-6240)', () => {
  it('destroys a gateway stream unread while the shared switch is off and never delivers it', async () => {
    await setRelay(true);
    relayCertificateSlot.setServing(tls.createSecureContext({ key: servingCert.keyPem, cert: servingCert.certPem }));
    const deliverHttpSocket = vi.fn(() => true);
    const machineSides: Duplex[] = [];
    const socket = await online(deps({
      deliverHttpSocket,
      openStream: async () => {
        const [machineSide, clientSide] = duplexPair();
        relaySides.push(clientSide);
        machineSides.push(machineSide);
        return machineSide;
      },
    }));
    socket.frame({ type: 'open', streamId: '0'.repeat(31) + '3', clientIp: '198.51.100.7', clientPort: 40000, via: 'gateway' });
    await flush();
    expect(machineSides).toHaveLength(1);
    expect(machineSides[0]!.destroyed).toBe(true);
    expect(deliverHttpSocket).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith('[mcp-relay] gateway stream refused: shared off');
    expect(JSON.stringify(warn.mock.calls)).not.toContain('198.51.100.7');
  });

  it('tags a gateway stream via gateway while the shared switch is on, and a plain stream passthrough', async () => {
    await setRelay(true, HOST, true);
    relayCertificateSlot.setServing(tls.createSecureContext({ key: servingCert.keyPem, cert: servingCert.certPem }));
    const deliverHttpSocket = vi.fn(() => true);
    const socket = await online(deps({ deliverHttpSocket, environmentIdentity: async () => ({ v: 1, environmentId: '0123abcd-0000-4000-8000-000000000000', label: 'desk', createdAt: '2026-12-06T00:00:00Z' }) }));
    const gateway = await relayedSocket(socket, deliverHttpSocket, 'gateway');
    expect(relayTagOf(gateway)).toEqual({ clientIp: '198.51.100.7', via: 'gateway' });
    const plain = await relayedSocket(socket, deliverHttpSocket);
    expect(relayTagOf(plain)).toEqual({ clientIp: '198.51.100.7', via: 'passthrough' });
  });
});
