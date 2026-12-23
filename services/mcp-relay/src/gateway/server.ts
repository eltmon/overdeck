// PAN-6243 WI-18 (FR-1, FR-5, FR-8, NFR-3): the gateway's HTTP server. Like
// the control server it never listens: the dispatcher terminates TLS for the
// gateway host and hands each TLSSocket in with the client address from the
// PROXY v2 header. Requests are routed by exact method and raw path to the
// route modules; the sign-in routes are rate limited per client IP here,
// /mcp per machine in its own module. Each request writes exactly one
// gateway_request log line with a fixed route name and nothing from the
// request itself. Node enforces headersTimeout and requestTimeout only on a
// server that listens, so each socket carries its own scheduler deadline: 10 s
// to start a request (the TLS handshake included), 30 s to deliver it.

import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type net from 'node:net';
import type { Duplex } from 'node:stream';
import type tls from 'node:tls';
import type { ReviewLoginConfig } from '../config.ts';
import type { RelayLog } from '../log.ts';
import type { Scheduler, TunnelRegistry } from '../tunnels.ts';
import {
  type ClientAddress,
  type GatewayBucket,
  type GatewayDeps,
  type GatewayHandler,
  type GatewayRequest,
  type GatewayRoute,
  type NoteFields,
  bearerOf,
  sendJson,
  sendText,
} from './context.ts';
import { createFlowStore } from './flows.ts';
import { loadIdTokenSigner } from './id-token.ts';
import { createIdentityClient } from './identity.ts';
import { type BucketRule, createGatewayLimits } from './limits.ts';
import { machineCallback, machinePage, machinePathLabel, machineStatus } from './machine-leg.ts';
import { mcpForward } from './mcp-forward.ts';
import { authorizationServerMetadata, protectedResourceMetadata } from './metadata.ts';
import { register } from './register.ts';
import { unwrapToken } from './seal.ts';
import { TEXT, accountCallback, authorize, errorPage, pick, reviewLogin } from './sign-in.ts';
import { revoke, token } from './token.ts';
import { createMachineFetch } from './upstream.ts';

export interface GatewayServer {
  handleSecureSocket(socket: tls.TLSSocket, client: ClientAddress): void;
  close(): Promise<void>;
}

export interface CreateGatewayOptions {
  hostname: string;
  key: Uint8Array;
  secret: string;
  accountUrl: string;
  openaiChallenge: string | null;
  reviewLogin: ReviewLoginConfig | null;
  idTokenKeyPath: string;
  registry: TunnelRegistry;
  scheduler: Scheduler;
  log: RelayLog;
  /** Tests only: the CA that signed the machines' certificates. */
  upstreamCa?: string;
  fetch?: typeof fetch;
  /** G-23: per-bucket overrides of the default limits. */
  limits?: Partial<Record<GatewayBucket, BucketRule>>;
}

export const HEADERS_TIMEOUT_MS = 10_000;
export const REQUEST_TIMEOUT_MS = 30_000;
export const KEEP_ALIVE_TIMEOUT_MS = 5_000;

const NOT_FOUND_RESPONSE = 'HTTP/1.1 404 Not Found\r\nConnection: close\r\nContent-Length: 0\r\n\r\n';

interface Route {
  readonly route: GatewayRoute;
  readonly handler: GatewayHandler;
  /** Limit bucket keyed by client IP, checked before the handler. */
  readonly bucket: GatewayBucket | null;
  /** A refused limit answers an HTML page instead of JSON. */
  readonly html: boolean;
}

const metadataResource: GatewayHandler = async (r) => sendJson(r, 200, protectedResourceMetadata(r.deps.origin));
const metadataServer: GatewayHandler = async (r) => sendJson(r, 200, authorizationServerMetadata(r.deps.origin));

const challenge: GatewayHandler = async (r) => {
  const value = r.deps.openaiChallenge;
  if (value === null) return sendText(r, 404, 'not found');
  sendText(r, 200, value);
};

const jwks: GatewayHandler = async (r) => sendJson(r, 200, r.deps.idToken.jwks());

/** G-14: answered from the sealed token alone, without a machine fetch. */
const userinfo: GatewayHandler = async (r) => {
  const bearer = bearerOf(r.req);
  const unwrapped = bearer === null ? null : unwrapToken(r.deps.key, 'access', bearer);
  if (unwrapped === null) {
    r.note({ outcome: 'bad_token' });
    return sendJson(r, 401, { error: 'invalid_token' }, { 'www-authenticate': 'Bearer error="invalid_token"' });
  }
  const { claims } = unwrapped;
  r.note({ accountId: claims.uid });
  sendJson(r, 200, { sub: claims.uid, email: claims.em, email_verified: true, preferred_username: claims.lg });
};

const notFound: GatewayHandler = async (r) => sendText(r, 404, 'not found');

function route(name: GatewayRoute, handler: GatewayHandler, bucket: GatewayBucket | null = null, html = false): Route {
  return { route: name, handler, bucket, html };
}

const EXACT: Readonly<Record<string, Route>> = {
  'GET /.well-known/oauth-protected-resource': route('metadata', metadataResource),
  'GET /.well-known/oauth-protected-resource/mcp': route('metadata', metadataResource),
  'GET /.well-known/oauth-authorization-server': route('metadata', metadataServer),
  'GET /.well-known/openid-configuration': route('metadata', metadataServer),
  'GET /.well-known/openai-apps-challenge': route('challenge', challenge),
  'POST /oauth/register': route('register', register, 'register'),
  'GET /oauth/authorize': route('authorize', authorize, 'sign_in', true),
  'GET /oauth/account-callback': route('account_callback', accountCallback, 'sign_in', true),
  'GET /oauth/review-login': route('review_login', reviewLogin, 'sign_in', true),
  // POST counts the review_login bucket in the handler: only a password attempt counts.
  'POST /oauth/review-login': route('review_login', reviewLogin, null, true),
  'GET /oauth/pick': route('pick', pick, 'sign_in', true),
  'POST /oauth/pick': route('pick', pick, 'sign_in', true),
  'GET /oauth/machine-callback': route('machine_callback', machineCallback, 'sign_in', true),
  'POST /oauth/token': route('token', token, 'token'),
  'POST /oauth/revoke': route('revoke', revoke, 'token'),
  'GET /oauth/userinfo': route('userinfo', userinfo),
  'GET /oauth/jwks': route('jwks', jwks),
  'POST /mcp': route('mcp', mcpForward),
  'GET /mcp': route('mcp', mcpForward),
  'DELETE /mcp': route('mcp', mcpForward),
};

const MACHINE_PAGE = route('machine_page', machinePage, 'sign_in', true);
const MACHINE_STATUS = route('machine_status', machineStatus, 'status');
const NOT_FOUND = route('not_found', notFound);

export function resolveRoute(method: string, path: string): Route {
  const exact = EXACT[`${method} ${path}`];
  if (exact !== undefined) return exact;
  if (method === 'GET' && machinePathLabel(path) !== null) return path.endsWith('/status') ? MACHINE_STATUS : MACHINE_PAGE;
  return NOT_FOUND;
}

function rawPathOf(url: string): string {
  const q = url.indexOf('?');
  return q === -1 ? url : url.slice(0, q);
}

export function createGatewayServer(deps: GatewayDeps, log: RelayLog): GatewayServer {
  const clients = new WeakMap<net.Socket | Duplex, ClientAddress>();
  const sockets = new Set<Duplex>();
  const deadlines = new Map<Duplex, unknown>();

  function clearDeadline(socket: Duplex): void {
    const handle = deadlines.get(socket);
    if (handle === undefined) return;
    deps.scheduler.clearTimeout(handle);
    deadlines.delete(socket);
  }

  /** Destroys `socket` unless the deadline is cleared or replaced within `ms`. */
  function armDeadline(socket: Duplex, ms: number): void {
    clearDeadline(socket);
    if (socket.destroyed) return;
    deadlines.set(
      socket,
      deps.scheduler.setTimeout(() => {
        deadlines.delete(socket);
        socket.destroy();
      }, ms),
    );
  }

  async function serve(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const startedAt = deps.scheduler.now();
    const socket = req.socket;
    // The request must arrive in full within the request deadline; the response has none.
    armDeadline(socket, REQUEST_TIMEOUT_MS);
    let delivered = false;
    const requestDelivered = () => {
      if (delivered) return;
      delivered = true;
      clearDeadline(socket);
    };
    req.once('end', requestDelivered);
    res.once('close', requestDelivered);
    // A kept-alive socket must start its next request within the headers deadline.
    res.once('finish', () => {
      requestDelivered();
      armDeadline(socket, HEADERS_TIMEOUT_MS);
    });
    const rawUrl = req.url ?? '/';
    const path = rawPathOf(rawUrl);
    const chosen = resolveRoute(req.method ?? '', path);
    const fields: NoteFields = { bytesIn: 0, bytesOut: 0 };
    const note = (more: NoteFields) => {
      if (more.hostname !== undefined) fields.hostname = more.hostname;
      if (more.accountId !== undefined) fields.accountId = more.accountId;
      if (more.outcome !== undefined) fields.outcome = more.outcome;
      if (more.bytesIn !== undefined) fields.bytesIn = (fields.bytesIn ?? 0) + more.bytesIn;
      if (more.bytesOut !== undefined) fields.bytesOut = (fields.bytesOut ?? 0) + more.bytesOut;
    };
    res.once('close', () => {
      const status = res.statusCode;
      log('gateway_request', {
        route: chosen.route,
        status,
        durationMs: deps.scheduler.now() - startedAt,
        bytesIn: fields.bytesIn,
        bytesOut: fields.bytesOut,
        outcome: fields.outcome ?? (status < 400 ? 'ok' : 'error'),
        ...(fields.hostname !== undefined ? { hostname: fields.hostname } : {}),
        ...(fields.accountId !== undefined ? { accountId: fields.accountId } : {}),
      });
    });

    let url: URL;
    try {
      url = new URL(rawUrl, deps.origin);
    } catch {
      url = new URL('/', deps.origin);
    }
    const client = clients.get(req.socket) ?? { ip: '', port: 0 };
    const r: GatewayRequest = { req, res, url, path, client, deps, note };

    if (chosen.bucket !== null) {
      const hit = deps.limits.hit(chosen.bucket, client.ip);
      if (!hit.allowed) {
        const retry = { 'retry-after': String(hit.retryAfterSeconds) };
        if (chosen.html) return errorPage(r, 429, TEXT.tooManyAttempts, 'rate_limited', retry);
        note({ outcome: 'rate_limited' });
        return sendJson(r, 429, { error: 'rate_limited' }, retry);
      }
    }
    try {
      await chosen.handler(r);
    } catch {
      note({ outcome: 'server_error' });
      if (!res.headersSent) sendJson(r, 500, { error: 'server_error' });
      else res.destroy();
    }
  }

  const server = http.createServer((req, res) => {
    void serve(req, res);
  });
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  server.on('clientError', (_error, socket) => socket.destroy());
  server.on('upgrade', (_req, socket: Duplex) => {
    socket.end(NOT_FOUND_RESPONSE);
    socket.destroy();
  });

  return {
    handleSecureSocket(socket, client) {
      clients.set(socket, client);
      sockets.add(socket);
      socket.on('error', () => {});
      socket.once('close', () => {
        sockets.delete(socket);
        clearDeadline(socket);
      });
      // Armed before the handshake, so a client that stalls the TLS handshake is dropped too.
      armDeadline(socket, HEADERS_TIMEOUT_MS);
      server.emit('connection', socket);
    },
    async close() {
      for (const socket of [...sockets]) socket.destroy();
      for (const handle of deadlines.values()) deps.scheduler.clearTimeout(handle);
      deadlines.clear();
      deps.flows.close();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

export async function createGateway(options: CreateGatewayOptions): Promise<GatewayServer> {
  const { hostname, registry, scheduler, log } = options;
  const origin = `https://${hostname}`;
  const randomHex = (bytes: number) => randomBytes(bytes).toString('hex');
  const review = options.reviewLogin;
  const deps: GatewayDeps = {
    hostname,
    origin,
    key: options.key,
    tunnels: registry,
    machine: createMachineFetch({ registry, scheduler, ...(options.upstreamCa !== undefined ? { ca: options.upstreamCa } : {}) }),
    flows: createFlowStore({ scheduler, randomHex }),
    limits: createGatewayLimits({ scheduler, ...(options.limits !== undefined ? { overrides: options.limits } : {}) }),
    identity: createIdentityClient({
      accountUrl: options.accountUrl,
      secret: options.secret,
      origin,
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
    }),
    idToken: await loadIdTokenSigner(options.idTokenKeyPath),
    reviewLogin:
      review === null
        ? null
        : {
            username: review.username,
            passwordSha256: review.passwordSha256,
            identity: { userId: review.userId, githubLogin: review.username, email: review.email },
          },
    openaiChallenge: options.openaiChallenge,
    scheduler,
    randomHex,
  };
  return createGatewayServer(deps, log);
}
