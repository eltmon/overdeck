import type { BrowserTabOwner } from '@overdeck/contracts';
import { describe, expect, it, vi } from 'vitest';

import type { AttributionInputs } from '../attribution.js';
import type { PreviewPort } from '../configured-ports.js';
import {
  DEV_SERVER_SCAN_TTL_MS,
  DevServers,
  LINKED_DEV_SERVERS_BUDGET_MS,
  PORT_DISCOVERY_OFF_MESSAGE,
  type DevServersDeps,
} from '../dev-servers.js';
import type { ListenerScan, ListeningSocket } from '../listeners.js';

const PAN_1: BrowserTabOwner = { kind: 'issue', issueId: 'PAN-1' };
const FOO: BrowserTabOwner = { kind: 'conversation', name: 'foo' };
const INPUTS: AttributionInputs = { projectRoots: [], conversations: [], agentIssue: () => null };

const socket = (port: number, pid: number | null, processName: string | null, host = '127.0.0.1'): ListeningSocket => ({
  host,
  port,
  pid,
  processName,
});

interface Fixture {
  sockets?: ListeningSocket[];
  scan?: ListenerScan;
  owners?: Record<number, ReadonlyArray<BrowserTabOwner>>;
  web?: ReadonlySet<number>;
  configured?: ReadonlyArray<PreviewPort>;
  refused?: ReadonlySet<number>;
  discovery?: boolean;
  now?: () => number;
}

function devServers(fixture: Fixture) {
  const collect = vi.fn(async (): Promise<ListenerScan> => fixture.scan ?? { supported: true, sockets: fixture.sockets ?? [] });
  const deps: DevServersDeps = {
    collect,
    attributionInputs: async () => INPUTS,
    attribute: async (pid) => fixture.owners?.[pid] ?? null,
    webProbe: { isWeb: async (_host, port) => fixture.web?.has(port) ?? true },
    configuredPorts: async (owner) => (owner.kind === 'issue' && owner.issueId === 'PAN-1' ? (fixture.configured ?? []) : []),
    refusedPorts: async () => fixture.refused ?? new Set(),
    portDiscovery: () => fixture.discovery ?? true,
    now: fixture.now ?? (() => 0),
  };
  return { service: new DevServers(deps), collect };
}

describe('DevServers.list', () => {
  it('lists an owner its attributed, web-answering servers', async () => {
    const { service } = devServers({
      sockets: [socket(5173, 200, 'vite'), socket(5174, 300, 'vite'), socket(5432, 200, 'postgres')],
      owners: { 200: [FOO, PAN_1], 300: [{ kind: 'issue', issueId: 'PAN-2' }] },
      web: new Set([5173, 5174]),
    });
    expect(await service.list({ owner: PAN_1 })).toEqual({
      servers: [
        {
          label: 'vite',
          url: 'http://localhost:5173/',
          port: 5173,
          status: 'running',
          source: 'discovered',
          owner: PAN_1,
          machine: null,
          pid: 200,
          processName: 'vite',
          stoppable: true,
        },
      ],
      discovery: 'on',
      unreachable: [],
    });
  });

  it('adds configured ports: a stopped row when no listener holds one, the configured label when one does', async () => {
    const { service } = devServers({
      sockets: [socket(3000, 200, 'node')],
      owners: { 200: [PAN_1] },
      configured: [
        { port: 3000, label: 'frontend' },
        { port: 8080, label: 'api' },
      ],
    });
    const { servers } = await service.list({ owner: PAN_1 });
    expect(servers.map(({ port, label, status, source }) => ({ port, label, status, source }))).toEqual([
      { port: 3000, label: 'frontend', status: 'running', source: 'discovered' },
      { port: 8080, label: 'api', status: 'stopped', source: 'configured' },
    ]);
    expect(servers[1]).toMatchObject({ owner: PAN_1, pid: null, stoppable: false, url: 'http://localhost:8080/' });
  });

  it('never lists refused ports, docker-proxy or a port two processes share as stoppable', async () => {
    const { service } = devServers({
      sockets: [
        socket(3011, 1, 'node'),
        socket(9000, 2, 'docker-proxy'),
        socket(4000, 3, 'node', '127.0.0.1'),
        socket(4000, 4, 'node', '::1'),
      ],
      refused: new Set([3011]),
    });
    expect(await service.list({ all: true })).toMatchObject({
      servers: [{ port: 4000, pid: null, owner: null, stoppable: false }],
      discovery: 'on',
    });
  });

  it("never lists the dashboard's own listeners", async () => {
    const { service } = devServers({ sockets: [socket(41234, process.pid, 'node'), socket(5173, 200, 'vite')], owners: { 200: [PAN_1] } });
    expect((await service.list({ all: true })).servers.map((server) => server.port)).toEqual([5173]);
  });

  it('answers discovery off with the Settings message and no rows', async () => {
    const { service, collect } = devServers({ sockets: [socket(3000, 1, 'node')], discovery: false });
    expect(await service.list({ all: true })).toEqual({
      servers: [],
      discovery: 'off',
      message: PORT_DISCOVERY_OFF_MESSAGE,
      unreachable: [],
    });
    expect(PORT_DISCOVERY_OFF_MESSAGE).toContain('Settings → Browser → Network');
    expect(collect).not.toHaveBeenCalled();
  });

  it('answers unsupported with the collector message', async () => {
    const { service } = devServers({ scan: { supported: false, message: 'Dev-server discovery is not available on aix.' } });
    expect(await service.list({ owner: PAN_1 })).toEqual({
      servers: [],
      discovery: 'unsupported',
      message: 'Dev-server discovery is not available on aix.',
      unreachable: [],
    });
  });

  it('reuses one scan for 3 s', async () => {
    let nowMs = 0;
    const { service, collect } = devServers({ sockets: [], now: () => nowMs });
    await service.list({ all: true });
    nowMs = DEV_SERVER_SCAN_TTL_MS - 1;
    await service.list({ owner: PAN_1 });
    expect(collect).toHaveBeenCalledTimes(1);
    nowMs = DEV_SERVER_SCAN_TTL_MS;
    await service.list({ all: true });
    expect(collect).toHaveBeenCalledTimes(2);
  });
});

// PAN-6047 WI-17: linked machines' rows.
describe('DevServers linked machines (PAN-6047)', () => {
  const FLY = { environmentId: 'env-fly', label: 'fly-abc', query: 'issue=PAN-1' };
  const ownerRow = { label: 'next', url: 'http://localhost:3000/', port: 3000, status: 'running', source: 'discovered', owner: PAN_1, machine: null, pid: 77, processName: 'node', stoppable: true };
  const linkedService = (fetch: (environmentId: string, query: string, signal: AbortSignal) => Promise<unknown>) =>
    new DevServers({
      collect: async () => ({ supported: true, sockets: [] }),
      attributionInputs: async () => INPUTS,
      attribute: async () => null,
      webProbe: { isWeb: async () => true },
      configuredPorts: async () => [],
      refusedPorts: async () => new Set(),
      portDiscovery: () => true,
      linked: { machinesFor: (owner) => (owner.kind === 'issue' ? [FLY] : []), fetch },
    });

  it("lists an owner machine's rows with its machine label", async () => {
    const fetch = vi.fn(async () => ({ servers: [ownerRow], discovery: 'on', unreachable: [] }));
    const listed = await linkedService(fetch).list({ owner: PAN_1 });
    expect(listed.servers).toEqual([{ ...ownerRow, owner: PAN_1, machine: { environmentId: 'env-fly', label: 'fly-abc' } }]);
    expect(listed.unreachable).toEqual([]);
    expect(fetch).toHaveBeenCalledWith('env-fly', 'issue=PAN-1', expect.any(AbortSignal));
    // The machine door answers with this machine's rows only.
    expect((await linkedService(fetch).list({ owner: PAN_1 }, { localOnly: true })).servers).toEqual([]);
  });

  it("drops the owner machine's label address from its rows: a linked row opens localhost on that machine", async () => {
    const labelled = { ...ownerRow, labelUrl: 'http://pan-1-3000.preview.localhost:41234/' };
    const listed = await linkedService(async () => ({ servers: [labelled], discovery: 'on', unreachable: [] })).list({ owner: PAN_1 });
    expect(listed.servers).toHaveLength(1);
    expect(listed.servers[0]).not.toHaveProperty('labelUrl');
    expect(listed.servers[0]).toMatchObject({ url: 'http://localhost:3000/', machine: { environmentId: 'env-fly' } });
  });

  it('lists a machine that does not answer within 2.5 s as unreachable, without its rows', async () => {
    vi.useFakeTimers();
    try {
      const service = linkedService((_environmentId, _query, signal) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('aborted')))));
      const listing = service.list({ owner: PAN_1 });
      await vi.advanceTimersByTimeAsync(LINKED_DEV_SERVERS_BUDGET_MS);
      expect(await listing).toMatchObject({ servers: [], unreachable: [{ environmentId: 'env-fly', label: 'fly-abc' }] });
    } finally {
      vi.useRealTimers();
    }
  });
});
