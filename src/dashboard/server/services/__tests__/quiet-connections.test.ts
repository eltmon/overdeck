/**
 * PAN-7440 FR-8: how many connections a quiet dashboard holds open. The real
 * directory client, link supervisor and SSH forward supervisor run on fake
 * transports for 10 minutes, and the MCP relay is off.
 */
import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';

vi.mock('../../../../lib/mcp/public-mcp.js', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  isPublicIngressOpen: () => false,
}));

import { ChannelOpenError } from '../../../../lib/anywhere/channel/open.js';
import type { ChannelSocket } from '../../../../lib/anywhere/channel/channel-socket.js';
import type { MachineLink } from '../../../../lib/anywhere/link-store.js';
import type { LinkRoute } from '../../../../lib/anywhere/routes.js';
import type { SshMachineRecord } from '../../../../lib/anywhere/ssh/machine-store.js';
import { DirectoryClient, type DirectorySocket } from '../directory-client.js';
import type { HeartbeatHandlers } from '../link-heartbeat.js';
import { LinkSupervisor, PROBE_TIMEOUT_MS } from '../link-supervisor.js';
import { getMcpRelayTunnelStatus, startMcpRelayTunnel, stopMcpRelayTunnel } from '../mcp-relay-service.js';
import { type ForwardChild, SshForwardSupervisor } from '../ssh-forward-supervisor.js';

const AT = '2026-11-01T00:00:00.000Z';
const KEY = 'b2'.repeat(32);
const MINUTE = 60_000;
const route = (url: string, kind: LinkRoute['kind']): LinkRoute => ({ url, kind, source: 'pairing', addedAt: AT });
const link = (name: string, routes: LinkRoute[]): MachineLink => ({
  id: `link-${name}`, environmentId: `env-${name}`, label: name, machineKey: KEY, token: `odk_${'9'.repeat(64)}`, access: 'operator',
  reverseTokenId: null, routes, createdAt: AT, revokedAt: null,
});
/** An SSH machine last reached over its LAN address, and a VPS last reached over Tailscale, its best route. */
const DESK = link('desk', [route('tcp://192.168.1.5:3011', 'lan'), route('tcp://100.101.1.5:3011', 'tailnet'), route('tcp://127.0.0.1:41234', 'ssh')]);
const VPS = link('vps', [route('tcp://100.101.1.6:3011', 'tailnet'), route('wss://vps.example.com/ws/link', 'public'), route('wss://vps.ts.net/ws/link', 'public')]);
const LAST: Record<string, string> = { 'link-desk': DESK.routes[0]!.url, 'link-vps': VPS.routes[0]!.url };

class FakeDirectorySocket extends EventEmitter {
  readyState: number = WebSocket.OPEN;
  send(data: string): void {
    if (data === 'ping') setTimeout(() => this.emit('message', Buffer.from('pong'), false), 20);
  }
  close(): void { this.readyState = WebSocket.CLOSED; }
  terminate(): void { this.close(); }
}

describe('a quiet dashboard (PAN-7440)', () => {
  let sockets: FakeDirectorySocket[];
  let channels: Array<{ url: string; link: string; open: boolean }>;
  let dialling: Map<string, number>;
  let mostDials: number;
  let heartbeats: Record<string, number>;
  /** Heartbeats the peers sent after the connect. */
  let sent: Record<string, number>;
  let gone: Set<string>;
  let sshChildren: EventEmitter[];
  let relayConnects: ReturnType<typeof vi.fn>;
  let supervisor: LinkSupervisor;
  let forwards: SshForwardSupervisor;
  let directory: DirectoryClient;

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-26T12:00:00.000Z'));
    sockets = [];
    channels = [];
    dialling = new Map();
    mostDials = 0;
    heartbeats = {};
    sent = {};
    gone = new Set();
    sshChildren = [];
    relayConnects = vi.fn();
    const linkOf = (url: string) => [DESK, VPS].find((entry) => entry.routes.some((candidate) => candidate.url === url))!;
    const record: SshMachineRecord = {
      id: 'rec-1', destination: 'me@desk', linkId: 'link-desk', environmentId: 'env-desk', localPort: 41234, remotePort: 3011,
      launch: 'managed', panPath: null, forwardPid: null, addedAt: AT,
    };

    directory = new DirectoryClient({
      readAccount: async () => ({ v: 1, baseUrl: 'https://overdeck.ai', accessToken: `odd_${'a'.repeat(64)}`, deviceId: 'd', label: 'studio', githubLogin: 'me', githubId: 1, signedInAt: AT }),
      readDirectoryUrl: async () => ({ url: 'https://connect.test' }),
      identity: async () => ({ environmentId: '00000000-0000-4000-8000-0000000000aa', label: 'studio' }),
      machineKey: async () => ({ publicKey: Buffer.alloc(32, 1), secretKey: Buffer.alloc(32, 2) }),
      endpoints: () => [],
      endpointsHash: () => '',
      serverVersion: '0.101.0',
      linkedEnvironmentIds: () => new Set(['env-desk', 'env-vps']),
      openSocket: () => {
        const socket = new FakeDirectorySocket();
        sockets.push(socket);
        setTimeout(() => {
          socket.emit('open');
          socket.emit('message', Buffer.from(JSON.stringify({
            type: 'welcome', protocol: 1, plan: 'tester', maxMachines: null, relayAllowed: true, inboxAllowed: true,
            relay: { month: '2026-12', bytesUsed: 0, capBytes: 1, stopped: false }, machines: [],
          })), false);
        }, 20);
        return socket as unknown as DirectorySocket;
      },
      random: () => 0.5,
      log: () => undefined,
      debug: () => undefined,
    });
    forwards = new SshForwardSupervisor({
      spawnForward: () => {
        const child = Object.assign(new EventEmitter(), { pid: 1, stderr: new EventEmitter(), kill: () => true });
        sshChildren.push(child);
        return child as unknown as ForwardChild;
      },
      pickPort: async () => 50_000,
      waitForPort: async () => true,
      listRecords: async () => [record],
      removeRecord: async () => null,
      updateRecord: async () => record,
      getLink: async () => DESK,
      setLinkRoutes: async () => null,
      updateLinkRoutes: () => undefined,
      lastRoute: (entry) => LAST[entry.id] ?? null,
      commandLineOf: async () => null,
      kill: () => undefined,
      now: () => Date.now(),
      random: () => 0.5,
      log: () => undefined,
    });
    supervisor = new LinkSupervisor({
      linksSnapshot: () => [DESK, VPS],
      localKey: async () => ({ publicKey: Buffer.alloc(32, 1), secretKey: Buffer.alloc(32, 2) }),
      openChannel: async (url) => {
        const { id } = linkOf(url);
        dialling.set(id, (dialling.get(id) ?? 0) + 1);
        mostDials = Math.max(mostDials, dialling.get(id)!);
        const answers = !gone.has(url) && (url !== 'tcp://127.0.0.1:41234' || sshChildren.length > 0);
        await new Promise((resolve) => setTimeout(resolve, answers ? 30 : PROBE_TIMEOUT_MS));
        dialling.set(id, dialling.get(id)! - 1);
        if (!answers) throw new ChannelOpenError('unreachable', `${url}: no answer`);
        const channel = { url, link: id, open: true };
        channels.push(channel);
        return { linkId: id, destroy: () => { channel.open = false; } } as unknown as ChannelSocket;
      },
      channelRequest: async (socket) => {
        const { environmentId } = [DESK, VPS].find((entry) => entry.id === (socket as unknown as { linkId: string }).linkId)!;
        return { status: 200, json: {
          descriptorVersion: 1, environmentId, label: 'peer', platform: { os: 'linux', arch: 'x64' }, serverVersion: '0.101.0', protocolVersion: 1,
          capabilities: { pairing: true, deviceSessions: true, terminalAuth: true, machineLinks: true }, machineKey: KEY, linkProtocol: 1, endpoints: [],
        } } as never;
      },
      openHeartbeat: async (channel, _token, handlers: HeartbeatHandlers) => {
        const { linkId } = channel as unknown as { linkId: string };
        const beat = () => handlers.onHeartbeat({ seq: 1, lastStall: null, endpointsHash: '', serverVersion: '0.101.0' });
        const timer = setInterval(() => { sent[linkId] = (sent[linkId] ?? 0) + 1; beat(); }, 15_000);
        return { close: () => clearInterval(timer) };
      },
      onHeartbeat: ({ id }) => { heartbeats[id] = (heartbeats[id] ?? 0) + 1; },
      markLinkRevoked: async () => null,
      setLinkRoutes: async () => null,
      serverVersion: '0.101.0',
      lastRoute: (entry) => LAST[entry.id] ?? null,
      needForward: (entry) => forwards.need(entry.id),
      now: () => Date.now(),
      random: () => 0.5,
      log: () => undefined,
    });
    await directory.start();
  });

  afterEach(() => {
    supervisor.stop();
    forwards.stop();
    directory.stop();
    stopMcpRelayTunnel();
    vi.useRealTimers();
  });

  async function start(): Promise<void> {
    await startMcpRelayTunnel({ connect: relayConnects as never, openStream: relayConnects as never });
    supervisor.start();
    await forwards.start();
  }
  const open = () => channels.filter((channel) => channel.open).map((channel) => channel.url).sort();

  it('holds one directory socket and one channel per link, no ssh and no relay, for 10 minutes', async () => {
    await start();
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(sockets).toHaveLength(1);
    expect(sockets[0]!.readyState).toBe(WebSocket.OPEN);
    expect(open()).toEqual([VPS.routes[0]!.url, DESK.routes[0]!.url].sort());
    expect(channels).toHaveLength(2); // nothing was opened and closed again either
    expect(mostDials).toBe(1);
    expect(sshChildren).toHaveLength(0);
    expect(relayConnects).not.toHaveBeenCalled();
    expect(getMcpRelayTunnelStatus().state).toBe('off');
    expect(heartbeats).toEqual(sent);
    expect(sent).toEqual({ 'link-desk': 39, 'link-vps': 39 });
  });

  it('starts one ssh process once LAN and Tailscale are gone', async () => {
    for (const candidate of DESK.routes.slice(0, 2)) gone.add(candidate.url);
    await start();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(sshChildren).toHaveLength(1);
    expect(supervisor.status('link-desk')).toMatchObject({ state: 'online', currentRoute: 'tcp://127.0.0.1:41234' });
    expect(open()).toHaveLength(2);
  });
});
