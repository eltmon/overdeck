/**
 * The dev-server list (PAN-6047 WI-3, PRD §5.1, D-13).
 *
 * One scan lists this machine's loopback and wildcard listeners, drops Overdeck's own ports and
 * `docker-proxy`, keeps the ones that answer HTTP (D-15) and attributes each to its owners
 * (D-14). A scan is cached for {@link DEV_SERVER_SCAN_TTL_MS}; there is no background poll.
 *
 * A query for one owner adds that owner's configured ports: one that a listener holds is a
 * running row, one that no listener holds is a `stopped` row. `{ all: true }` (operator only)
 * lists every discovered row, unattributed ones with `owner: null`.
 *
 * With `browser.network.port_discovery: false` the answer is `discovery: 'off'` with no rows.
 * With `browser.network.localhost_labels: true` (WI-7, D-17) each attributed server is registered
 * with the label proxy after the scan and its row carries `labelUrl`; a scan with labels off
 * unregisters every label.
 *
 * WI-17: an owner query also asks every linked machine associated with the owner (its own
 * `/api/machines/dev-servers`) within LINKED_DEV_SERVERS_BUDGET_MS; their rows carry
 * `machine: { environmentId, label }`, and a machine that does not answer is listed in
 * `unreachable` with none of its rows.
 */
import {
  BrowserDevServerList as BrowserDevServerListSchema,
  type BrowserDevServer,
  type BrowserDevServerList,
  type BrowserDevServerMachine,
  type BrowserTabOwner,
} from '@overdeck/contracts';
import { Option, Schema } from 'effect';

import type { AttributionInputs } from './attribution.js';
import { isDroppedProcessName } from './attribution.js';
import { stoppedConfiguredPorts, type PreviewPort } from './configured-ports.js';
import { labelRouteKey, type LabelRoute } from './label-proxy.js';
import type { ListenerScan, ListeningSocket } from './listeners.js';
import type { WebProbe } from './web-probe.js';

export const DEV_SERVER_SCAN_TTL_MS = 3_000;
export const LINKED_DEV_SERVERS_BUDGET_MS = 2_500;
export const PORT_DISCOVERY_OFF_MESSAGE =
  'Dev-server discovery is off. Turn it on in Settings → Browser → Network.';

export type DevServerQuery = { readonly owner: BrowserTabOwner } | { readonly all: true };

export interface DevServersDeps {
  readonly collect: () => Promise<ListenerScan>;
  readonly attributionInputs: () => Promise<AttributionInputs>;
  readonly attribute: (
    pid: number,
    processName: string | null,
    inputs: AttributionInputs,
  ) => Promise<ReadonlyArray<BrowserTabOwner> | null>;
  readonly webProbe: WebProbe;
  /** The ports configured for an owner's workspace (assigned ports and workspace services). */
  readonly configuredPorts: (owner: BrowserTabOwner) => Promise<ReadonlyArray<PreviewPort>>;
  /** Ports never listed: Overdeck's own and its proxies'. */
  readonly refusedPorts: () => Promise<ReadonlySet<number>>;
  /** `browser.network.port_discovery`. */
  readonly portDiscovery: () => boolean;
  /** WI-7: `browser.network.localhost_labels` and the label proxy's registrations. */
  readonly labels?: {
    readonly enabled: () => boolean;
    readonly replaceRoutes: (routes: ReadonlyArray<LabelRoute>) => Promise<ReadonlyMap<string, string>>;
  };
  readonly now?: () => number;
  /** The dashboard's own pid: its listeners (label proxy, SOCKS servers) are never dev servers. */
  readonly selfPid?: number;
  /** WI-17: the linked machines an owner's dev servers may run on, and how to ask one. */
  readonly linked?: {
    readonly machinesFor: (owner: BrowserTabOwner) => ReadonlyArray<BrowserDevServerMachine & { readonly query: string }>;
    /** The owner machine's answer body for `/api/machines/dev-servers?<query>`; rejects on failure. */
    readonly fetch: (environmentId: string, query: string, signal: AbortSignal) => Promise<unknown>;
  };
}

const decodeLinkedList = Schema.decodeUnknownOption(BrowserDevServerListSchema);

/** One port's listener as a scan found it. */
interface ScannedServer {
  readonly port: number;
  /** null when two processes share the port. */
  readonly pid: number | null;
  readonly processName: string | null;
  readonly owners: ReadonlyArray<BrowserTabOwner>;
}

interface Scan {
  readonly supported: true;
  /** Ports a listener holds, refused ports left out. */
  readonly listening: ReadonlySet<number>;
  /** Listening ports that answer HTTP, attributed or not. */
  readonly servers: ReadonlyArray<ScannedServer>;
  /** WI-7: each labelled server's label URL, by port. */
  readonly labelUrls: ReadonlyMap<number, string>;
}

type ScanResult = Scan | { readonly supported: false; readonly message: string };

const sameOwner = (a: BrowserTabOwner, b: BrowserTabOwner): boolean =>
  (a.kind === 'issue' && b.kind === 'issue' && a.issueId.toUpperCase() === b.issueId.toUpperCase()) ||
  (a.kind === 'conversation' && b.kind === 'conversation' && a.name === b.name);

const urlFor = (port: number): string => `http://localhost:${port}/`;

/** Groups sockets by port; a port two processes hold has no single pid. */
const byPort = (sockets: ReadonlyArray<ListeningSocket>): Map<number, ReadonlyArray<ListeningSocket>> => {
  const ports = new Map<number, ListeningSocket[]>();
  for (const socket of sockets) {
    const group = ports.get(socket.port);
    if (group) group.push(socket);
    else ports.set(socket.port, [socket]);
  }
  return ports;
};

export class DevServers {
  private cached: { readonly at: number; readonly scan: Promise<ScanResult> } | null = null;

  constructor(private readonly deps: DevServersDeps) {}

  /** Drops the cached scan, so the next list sees a server that just stopped. */
  invalidate(): void {
    this.cached = null;
  }

  private now(): number {
    return (this.deps.now ?? Date.now)();
  }

  private scan(): Promise<ScanResult> {
    const now = this.now();
    if (this.cached !== null && now - this.cached.at < DEV_SERVER_SCAN_TTL_MS) return this.cached.scan;
    const scan = this.runScan();
    this.cached = { at: now, scan };
    // A failed scan is not cached.
    scan.catch(() => {
      if (this.cached?.scan === scan) this.cached = null;
    });
    return scan;
  }

  private async runScan(): Promise<ScanResult> {
    const result = await this.deps.collect();
    if (!result.supported) return result;
    const refused = await this.deps.refusedPorts();
    const selfPid = this.deps.selfPid ?? process.pid;
    const ports = [...byPort(result.sockets.filter((socket) => socket.pid !== selfPid))].filter(([port]) => !refused.has(port));
    const inputs = await this.deps.attributionInputs();
    const servers = await Promise.all(
      ports.map(async ([port, sockets]): Promise<ScannedServer | null> => {
        const pids = new Set(sockets.map((socket) => socket.pid));
        const first = sockets[0]!;
        const pid = pids.size === 1 ? first.pid : null;
        const processName = sockets.find((socket) => socket.processName !== null)?.processName ?? null;
        if (sockets.some((socket) => isDroppedProcessName(socket.processName))) return null;
        const host = sockets.find((socket) => socket.host === '127.0.0.1' || socket.host === 'localhost')?.host ?? first.host;
        if (!(await this.deps.webProbe.isWeb(host, port))) return null;
        const owners = pid === null ? null : await this.deps.attribute(pid, processName, inputs);
        return { port, pid, processName, owners: owners ?? [] };
      }),
    );
    const kept = servers.filter((server): server is ScannedServer => server !== null).sort((a, b) => a.port - b.port);
    return {
      supported: true,
      listening: new Set(ports.map(([port]) => port)),
      servers: kept,
      labelUrls: await this.registerLabels(kept),
    };
  }

  /** Registers the attributed servers with the label proxy when labels are on; off unregisters them all. */
  private async registerLabels(servers: ReadonlyArray<ScannedServer>): Promise<ReadonlyMap<number, string>> {
    const labels = this.deps.labels;
    if (!labels) return new Map();
    const routes = labels.enabled()
      ? servers.flatMap((server) => (server.owners[0] ? [{ owner: server.owners[0], port: server.port }] : []))
      : [];
    const urls = await labels.replaceRoutes(routes);
    return new Map(routes.flatMap((route) => {
      const url = urls.get(labelRouteKey(route));
      return url === undefined ? [] : [[route.port, url] as const];
    }));
  }

  /** `localOnly`: this machine's rows only (the machine door answers linked machines with it). */
  async list(query: DevServerQuery, options: { readonly localOnly?: boolean } = {}): Promise<BrowserDevServerList> {
    if (!this.deps.portDiscovery()) {
      return { servers: [], discovery: 'off', message: PORT_DISCOVERY_OFF_MESSAGE, unreachable: [] };
    }
    const linked = 'owner' in query && options.localOnly !== true ? this.linkedRows(query.owner) : Promise.resolve({ servers: [], unreachable: [] });
    const scan = await this.scan();
    const remote = await linked;
    if (!scan.supported) return { servers: remote.servers, discovery: 'unsupported', message: scan.message, unreachable: remote.unreachable };
    const servers = 'all' in query ? this.allRows(scan) : await this.ownerRows(scan, query.owner);
    return { servers: [...servers, ...remote.servers], discovery: 'on', unreachable: remote.unreachable };
  }

  /** WI-17: rows of the linked machines associated with the owner, each asked within the budget. */
  private async linkedRows(owner: BrowserTabOwner): Promise<{ servers: BrowserDevServer[]; unreachable: BrowserDevServerMachine[] }> {
    const linked = this.deps.linked;
    if (!linked) return { servers: [], unreachable: [] };
    const answers = await Promise.all(
      linked.machinesFor(owner).map(async ({ environmentId, label, query }) => {
        const machine = { environmentId, label };
        const controller = new AbortController();
        let timer: ReturnType<typeof setTimeout> | undefined;
        const budget = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error('timed out'));
          }, LINKED_DEV_SERVERS_BUDGET_MS);
        });
        try {
          const decoded = decodeLinkedList(await Promise.race([linked.fetch(environmentId, query, controller.signal), budget]));
          if (Option.isNone(decoded)) return { machine, rows: null };
          // A linked row opens localhost:<port> on its machine: the owner's label address names that
          // machine's label proxy, and labels for linked tabs are out of scope (PRD NonGoal).
          return { machine, rows: decoded.value.servers.map(({ labelUrl: _labelUrl, ...server }) => ({ ...server, owner, machine })) };
        } catch {
          return { machine, rows: null };
        } finally {
          clearTimeout(timer);
        }
      }),
    );
    return {
      servers: answers.flatMap((answer) => answer.rows ?? []),
      unreachable: answers.flatMap((answer) => (answer.rows === null ? [answer.machine] : [])),
    };
  }

  private allRows(scan: Scan): BrowserDevServer[] {
    return scan.servers.map((server) => this.discoveredRow(server, server.owners[0] ?? null, scan));
  }

  private async ownerRows(scan: Scan, owner: BrowserTabOwner): Promise<BrowserDevServer[]> {
    const rows = new Map<number, BrowserDevServer>();
    for (const server of scan.servers) {
      if (server.owners.some((candidate) => sameOwner(candidate, owner))) rows.set(server.port, this.discoveredRow(server, owner, scan));
    }
    const refused = await this.deps.refusedPorts();
    const configured = (await this.deps.configuredPorts(owner)).filter(({ port }) => !refused.has(port));
    for (const { port, label } of configured) {
      const row = rows.get(port);
      if (row) {
        rows.set(port, { ...row, label });
        continue;
      }
      // Another process (or nobody Overdeck knows) holds the owner's configured port.
      const server = scan.servers.find((candidate) => candidate.port === port);
      if (server) rows.set(port, { ...this.discoveredRow(server, owner, scan), label, source: 'configured', stoppable: false });
    }
    for (const stopped of stoppedConfiguredPorts(configured, scan.listening)) {
      rows.set(stopped.port, {
        label: stopped.label,
        url: urlFor(stopped.port),
        port: stopped.port,
        status: stopped.status,
        source: stopped.source,
        owner,
        machine: null,
        pid: null,
        processName: null,
        stoppable: false,
      });
    }
    return [...rows.values()].sort((a, b) => a.port - b.port);
  }

  private discoveredRow(server: ScannedServer, owner: BrowserTabOwner | null, scan: Scan): BrowserDevServer {
    const labelUrl = scan.labelUrls.get(server.port);
    return {
      label: server.processName ?? `Port ${server.port}`,
      url: urlFor(server.port),
      port: server.port,
      status: 'running',
      source: 'discovered',
      owner,
      machine: null,
      pid: server.pid,
      processName: server.processName,
      stoppable: server.pid !== null,
      ...(labelUrl === undefined ? {} : { labelUrl }),
    };
  }
}
