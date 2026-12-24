// Ported from Orca (MIT, Copyright (c) 2026 Lovecast Inc.)
// upstream: src/main/ports/workspace-labels/localhost-worktree-label-proxy.ts @ e11a9dfb860
// upstream: src/shared/workspace/ports/localhost-worktree-labels.ts @ e11a9dfb860
/**
 * Localhost label proxy (PAN-6047 WI-7, D-17, ORCA-26).
 *
 * Gives each discovered dev server a readable address, `http://<label>.preview.localhost:<proxy>/`,
 * so two workspaces' servers keep their cookies apart. A label is `<ownerSlug>-<port>`: the
 * lowercased issue id, or the conversation name lowercased with every run of characters outside
 * `[a-z0-9]` replaced by `-`, trimmed of `-` and cut to 30 characters. A taken label gets `-2`,
 * `-3`, … Chromium resolves `*.localhost` to loopback itself.
 *
 * The proxy starts on the first registration and listens on `127.0.0.1:0`. It forwards only to
 * `127.0.0.1:<registered port>`, keeps every request header (Host included), adds
 * `X-Forwarded-Host` (the label host) and `X-Forwarded-Proto: http`, and pipes WebSocket
 * upgrades. An unknown label answers 404 "Unknown Overdeck localhost label.".
 *
 * Deviations from Orca: the suffix is `.preview.localhost`; labels come from the owner, not a
 * worktree; Orca rewrites `Host` to the target, Overdeck keeps it (D-17); registrations are
 * replaced as a whole after each scan (`replaceRoutes`), so a port that is gone is unregistered.
 */
import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';

import type { BrowserTabOwner } from '@overdeck/contracts';

import { guardConnections } from '../../connection-guard.js';

export const LOCALHOST_LABEL_SUFFIX = '.preview.localhost';
export const UNKNOWN_LABEL_MESSAGE = 'Unknown Overdeck localhost label.';
const OWNER_SLUG_MAX_LENGTH = 30;
const TARGET_HOST = '127.0.0.1';

/** The owner part of a label (D-17). */
export function ownerSlug(owner: BrowserTabOwner): string {
  const raw = owner.kind === 'issue' ? owner.issueId : owner.kind === 'conversation' ? owner.name : (owner.group ?? 'tab');
  const slug = raw
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, OWNER_SLUG_MAX_LENGTH)
    .replace(/-+$/g, '');
  return slug || 'workspace';
}

export function baseLabel(owner: BrowserTabOwner, port: number): string {
  return `${ownerSlug(owner)}-${port}`;
}

export interface LabelRoute {
  readonly owner: BrowserTabOwner;
  readonly port: number;
}

interface RegisteredRoute {
  readonly label: string;
  readonly routeKey: string;
  readonly port: number;
}

const ownerKey = (owner: BrowserTabOwner): string =>
  owner.kind === 'issue' ? `issue:${owner.issueId.toUpperCase()}` : owner.kind === 'conversation' ? `conversation:${owner.name}` : `floating:${owner.group ?? ''}`;

export const labelRouteKey = (route: LabelRoute): string => `${ownerKey(route.owner)}|${route.port}`;

export class LocalhostLabelProxy {
  private server: Server | null = null;
  private listenPort: number | null = null;
  private serverReady: Promise<void> | null = null;
  private readonly routes = new Map<string, RegisteredRoute>();
  private readonly routeKeys = new Map<string, string>();

  /** The port the proxy listens on, or null before the first registration. */
  get port(): number | null {
    return this.listenPort;
  }

  async registerRoute(route: LabelRoute): Promise<{ readonly label: string; readonly url: string }> {
    await this.ensureServer();
    const routeKey = labelRouteKey(route);
    const label = this.routeKeys.get(routeKey) ?? this.nextAvailableLabel(baseLabel(route.owner, route.port));
    this.routes.set(label, { label, routeKey, port: route.port });
    this.routeKeys.set(routeKey, label);
    return { label, url: this.buildLabeledUrl(label) };
  }

  /**
   * Replaces every registration with `routes` (a scan's result): routes that are gone are
   * unregistered, kept ones keep their label. Answers the label URL of each route by its key.
   * No routes and no server yet: nothing starts.
   */
  async replaceRoutes(routes: ReadonlyArray<LabelRoute>): Promise<ReadonlyMap<string, string>> {
    const keep = new Set(routes.map(labelRouteKey));
    for (const [label, route] of this.routes) {
      if (!keep.has(route.routeKey)) {
        this.routes.delete(label);
        this.routeKeys.delete(route.routeKey);
      }
    }
    const urls = new Map<string, string>();
    for (const route of routes) urls.set(labelRouteKey(route), (await this.registerRoute(route)).url);
    return urls;
  }

  async close(): Promise<void> {
    const server = this.server;
    this.server = null;
    this.listenPort = null;
    this.serverReady = null;
    this.routes.clear();
    this.routeKeys.clear();
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  }

  private async ensureServer(): Promise<void> {
    if (this.server && this.listenPort !== null) return;
    if (this.serverReady) {
      await this.serverReady;
      return;
    }
    const server = http.createServer((request, response) => {
      this.handleRequest(request, response);
    });
    guardConnections(server); // PAN-7249
    server.on('upgrade', (request, socket, head) => {
      this.handleUpgrade(request, socket, head);
    });
    this.serverReady = new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        const address = server.address();
        if (!address || typeof address === 'string') {
          reject(new Error('Failed to start the localhost label proxy.'));
          return;
        }
        this.listenPort = address.port;
        this.server = server;
        resolve();
      });
    });
    try {
      await this.serverReady;
    } catch (error) {
      this.serverReady = null;
      throw error;
    }
  }

  private nextAvailableLabel(base: string): string {
    if (!this.routes.has(base)) return base;
    for (let index = 2; index < 1000; index += 1) {
      const candidate = `${base}-${index}`;
      if (!this.routes.has(candidate)) return candidate;
    }
    throw new Error('No available localhost label.');
  }

  private buildLabeledUrl(label: string): string {
    if (this.listenPort === null) throw new Error('The localhost label proxy is not running.');
    return `http://${label}${LOCALHOST_LABEL_SUFFIX}:${this.listenPort}/`;
  }

  private handleRequest(request: IncomingMessage, response: ServerResponse): void {
    const route = this.routeForRequest(request);
    if (!route) {
      response.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      response.end(UNKNOWN_LABEL_MESSAGE);
      return;
    }
    const proxyRequest = http.request({
      hostname: TARGET_HOST,
      port: route.port,
      path: request.url || '/',
      method: request.method,
      headers: requestHeadersForTarget(request),
    });
    // Downstream errors must release upstream work rather than leak requests.
    request.on('error', () => proxyRequest.destroy());
    response.on('error', () => proxyRequest.destroy());
    proxyRequest.on('response', (proxyResponse) => {
      proxyResponse.on('error', () => response.destroy());
      response.writeHead(proxyResponse.statusCode ?? 502, proxyResponse.headers);
      proxyResponse.pipe(response);
    });
    proxyRequest.on('error', (error) => {
      // After headers are sent, destroy the response instead of attempting a 502.
      if (response.headersSent) {
        response.destroy(error);
        return;
      }
      response.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      response.end(`Proxy failed for ${route.label}: ${error.message}`);
    });
    request.pipe(proxyRequest);
  }

  private handleUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    const route = this.routeForRequest(request);
    if (!route) {
      socket.destroy();
      return;
    }
    const targetSocket = net.connect(route.port, TARGET_HOST, () => {
      targetSocket.write(`${request.method ?? 'GET'} ${request.url || '/'} HTTP/${request.httpVersion}\r\n`);
      for (const [name, value] of Object.entries(requestHeadersForTarget(request))) {
        if (Array.isArray(value)) {
          for (const entry of value) targetSocket.write(`${name}: ${entry}\r\n`);
        } else if (value !== undefined) {
          targetSocket.write(`${name}: ${String(value)}\r\n`);
        }
      }
      targetSocket.write('\r\n');
      if (head.length > 0) targetSocket.write(head);
      targetSocket.pipe(socket);
      socket.pipe(targetSocket);
    });
    targetSocket.on('error', () => socket.destroy());
    socket.on('error', () => targetSocket.destroy());
  }

  private routeForRequest(request: IncomingMessage): RegisteredRoute | null {
    const host = String(request.headers.host ?? '').split(':')[0]?.toLowerCase() ?? '';
    if (!host.endsWith(LOCALHOST_LABEL_SUFFIX)) return null;
    return this.routes.get(host.slice(0, -LOCALHOST_LABEL_SUFFIX.length)) ?? null;
  }
}

/** Keeps every request header, Host included; adds the forwarded host and protocol (D-17). */
function requestHeadersForTarget(request: IncomingMessage): http.OutgoingHttpHeaders {
  return {
    ...request.headers,
    'x-forwarded-host': request.headers.host,
    'x-forwarded-proto': 'http',
  };
}

let sharedProxy: LocalhostLabelProxy | null = null;

/** The server's one label proxy, created on first use. */
export function sharedLocalhostLabelProxy(): LocalhostLabelProxy {
  sharedProxy ??= new LocalhostLabelProxy();
  return sharedProxy;
}
