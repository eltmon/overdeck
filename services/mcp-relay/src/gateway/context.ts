// PAN-6243 (G-1): the gateway's shared interfaces and small HTTP helpers.
// Every route module and every infrastructure module imports its types from
// here, so only server.ts imports them all. Nothing in this file logs: each
// helper records the bytes it wrote through the request's `note`, and
// server.ts writes the one gateway_request line per request.

import type http from 'node:http';
import type { Readable } from 'node:stream';
import type { SharedDeclaration } from '../../../../packages/contracts/src/mcp-relay.ts';
import type { Scheduler } from '../tunnels.ts';

export interface ClientAddress {
  readonly ip: string;
  readonly port: number;
}
export interface GatewayIdentity {
  readonly userId: string;
  readonly githubLogin: string;
  readonly email: string;
}

export type GatewayRoute =
  | 'metadata'
  | 'challenge'
  | 'register'
  | 'authorize'
  | 'account_callback'
  | 'review_login'
  | 'pick'
  | 'machine_page'
  | 'machine_status'
  | 'machine_callback'
  | 'token'
  | 'revoke'
  | 'userinfo'
  | 'jwks'
  | 'mcp'
  | 'not_found';

export interface GatewayTunnels {
  tunnelFor(hostname: string): { userId: string; shared: SharedDeclaration | null } | null;
  sharedTunnelsFor(userId: string): Array<{ hostname: string; label: string }>;
}

export interface MachineRequest {
  readonly method: 'GET' | 'POST';
  /** Path and query, starting with '/'. */
  readonly path: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: Buffer | Readable;
}
export type MachineResult =
  | {
      readonly ok: true;
      readonly status: number;
      readonly headers: http.IncomingHttpHeaders;
      readonly body: Readable;
      release(): void;
    }
  | { readonly ok: false; readonly reason: 'no_tunnel' | 'busy' | 'unreachable' };
export type MachineFetch = (hostname: string, client: ClientAddress, request: MachineRequest) => Promise<MachineResult>;

export interface Flow {
  /** 32 hex. */
  readonly id: string;
  /** Created + 15 min. */
  readonly expiresAt: number;
  readonly clientId: string;
  readonly clientName: string;
  readonly redirectUri: string;
  readonly clientState: string | null;
  /** The client's S256 challenge, passed to the machine (D-3). */
  readonly codeChallenge: string;
  /** Space-joined level words from scope; '' when none. */
  readonly levels: string;
  readonly openid: boolean;
  readonly nonce: string | null;
  /** PKCE verifier for the account leg, 64 hex. */
  readonly accountVerifier: string;
  identity: GatewayIdentity | null;
  hostLabel: string | null;
  machineClientId: string | null;
}
export interface CodeEntry {
  readonly clientId: string;
  readonly redirectUri: string;
  readonly hostLabel: string;
  readonly identity: GatewayIdentity;
  readonly machineClientId: string;
  readonly machineCode: string;
  readonly openid: boolean;
  readonly nonce: string | null;
}
export interface FlowStore {
  /** Null when 10,000 live flows exist. `cookieNonce` goes into the cookie; the flow keeps only its SHA-256. */
  create(
    fields: Omit<Flow, 'id' | 'expiresAt' | 'identity' | 'hostLabel' | 'machineClientId'>,
  ): { flow: Flow; cookieNonce: string } | null;
  /** The live flow whose stored hash matches SHA-256(cookieNonce) (constant time); null otherwise. */
  get(flowId: string, cookieNonce: string): Flow | null;
  delete(flowId: string): void;
  /** Null when 10,000 live codes exist. Returns a 32-hex code id, live 60 s. */
  putCode(entry: CodeEntry): string | null;
  /** Single use: removes and returns a live entry; null for unknown, expired or used. */
  takeCode(code: string): CodeEntry | null;
  /** Entries held in memory now, expired ones not yet swept included. */
  size(): { flows: number; codes: number };
  /** Stops the expiry sweep and drops every flow and code. */
  close(): void;
}

export type GatewayBucket = 'register' | 'sign_in' | 'status' | 'token' | 'review_login' | 'mcp';

export interface GatewayLimits {
  /** True when the hit is allowed; otherwise the seconds until the bucket's window ends. */
  hit(bucket: GatewayBucket, key: string): { allowed: true } | { allowed: false; retryAfterSeconds: number };
}

export type IdentityResult =
  | { readonly ok: true; readonly identity: GatewayIdentity }
  | { readonly ok: false; readonly reason: 'access_denied' | 'invalid_grant' | 'unavailable' };
export interface IdentityClient {
  /** The browser URL for the account service's gateway sign-in (S-A `GET /auth/mcp-gateway`). */
  startUrl(flowId: string, codeChallenge: string): string;
  redeem(code: string, codeVerifier: string): Promise<IdentityResult>;
}

export interface IdTokenSigner {
  jwks(): { keys: Array<Record<string, string>> };
  sign(claims: Record<string, unknown>): string;
}

export interface ReviewLogin {
  readonly username: string;
  readonly passwordSha256: string;
  readonly identity: GatewayIdentity;
}

export interface GatewayDeps {
  /** The gateway host, e.g. mcp.overdeck.ai. */
  readonly hostname: string;
  /** `https://${hostname}`. */
  readonly origin: string;
  /** Seal key. */
  readonly key: Uint8Array;
  readonly tunnels: GatewayTunnels;
  readonly machine: MachineFetch;
  readonly flows: FlowStore;
  readonly limits: GatewayLimits;
  readonly identity: IdentityClient;
  readonly idToken: IdTokenSigner;
  readonly reviewLogin: ReviewLogin | null;
  readonly openaiChallenge: string | null;
  readonly scheduler: Scheduler;
  readonly randomHex: (bytes: number) => string;
}

export interface NoteFields {
  hostname?: string;
  accountId?: string;
  outcome?: string;
  bytesIn?: number;
  bytesOut?: number;
}

export interface GatewayRequest {
  readonly req: http.IncomingMessage;
  readonly res: http.ServerResponse;
  /** Parsed against deps.origin. */
  readonly url: URL;
  /** Raw path before '?', not decoded. */
  readonly path: string;
  readonly client: ClientAddress;
  readonly deps: GatewayDeps;
  /** Adds fields to this request's gateway_request line; bytesIn and bytesOut add up. */
  note(fields: NoteFields): void;
}
export type GatewayHandler = (request: GatewayRequest) => Promise<void>;

// ── HTTP helpers ──────────────────────────────────────────────────────────────

export const FLOW_COOKIE_NAME = '__Host-odg_flow';
export const CLEAR_FLOW_COOKIE = `${FLOW_COOKIE_NAME}=; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
const HEX32_RE = /^[0-9a-f]{32}$/;

function send(
  r: GatewayRequest,
  status: number,
  body: string | Buffer,
  headers: Readonly<Record<string, string | string[]>>,
): void {
  const bytes = typeof body === 'string' ? Buffer.from(body, 'utf8') : body;
  r.res.writeHead(status, { ...headers, 'content-length': String(bytes.length) });
  r.res.end(bytes);
  r.note({ bytesOut: bytes.length });
}

export function sendJson(
  r: GatewayRequest,
  status: number,
  body: unknown,
  headers: Readonly<Record<string, string | string[]>> = {},
): void {
  send(r, status, JSON.stringify(body), {
    'content-type': 'application/json',
    'cache-control': 'no-store',
    ...headers,
  });
}

export function sendText(
  r: GatewayRequest,
  status: number,
  text: string,
  headers: Readonly<Record<string, string | string[]>> = {},
): void {
  send(r, status, text, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers });
}

export function htmlCsp(nonce: string): string {
  return `default-src 'none'; style-src 'nonce-${nonce}'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`;
}

export function sendHtml(
  r: GatewayRequest,
  status: number,
  html: string,
  nonce: string,
  headers: Readonly<Record<string, string | string[]>> = {},
): void {
  send(r, status, html, {
    'content-type': 'text/html; charset=utf-8',
    'cache-control': 'no-store',
    // same-origin, never no-referrer: under no-referrer a browser sends `Origin: null` on the
    // page's own form POST, and isSameOrigin refuses it. Other origins still get no referrer.
    'referrer-policy': 'same-origin',
    'x-frame-options': 'DENY',
    'content-security-policy': htmlCsp(nonce),
    ...headers,
  });
}

export function sendRedirect(
  r: GatewayRequest,
  status: 302 | 303,
  location: string,
  headers: Readonly<Record<string, string | string[]>> = {},
): void {
  send(r, status, '', { 'cache-control': 'no-store', ...headers, location });
}

/**
 * The request body, or 'too_large': refused at once when content-length is above `maxBytes`,
 * otherwise collected until `maxBytes + 1` bytes arrive.
 */
export function readBody(req: http.IncomingMessage, maxBytes: number): Promise<Buffer | 'too_large'> {
  const declared = req.headers['content-length'];
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) {
    req.resume();
    return Promise.resolve('too_large');
  }
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (value: Buffer | 'too_large') => {
      if (done) return;
      done = true;
      req.off('data', onData);
      req.off('end', onEnd);
      req.off('error', onError);
      resolve(value);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        req.resume();
        finish('too_large');
        return;
      }
      chunks.push(chunk);
    };
    const onEnd = () => finish(Buffer.concat(chunks, size));
    const onError = (error: Error) => {
      if (done) return;
      done = true;
      reject(error);
    };
    req.on('data', onData);
    req.on('end', onEnd);
    req.on('error', onError);
    req.resume();
  });
}

/** A machine response body, or 'too_large' past `maxBytes`, or null when the stream fails. */
export function readCapped(stream: Readable, maxBytes: number): Promise<Buffer | 'too_large' | null> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    const finish = (value: Buffer | 'too_large' | null) => {
      if (done) return;
      done = true;
      stream.off('data', onData);
      resolve(value);
    };
    const onData = (chunk: Buffer) => {
      size += chunk.length;
      if (size > maxBytes) {
        stream.destroy();
        finish('too_large');
        return;
      }
      chunks.push(chunk);
    };
    stream.on('data', onData);
    stream.once('end', () => finish(Buffer.concat(chunks, size)));
    stream.once('error', () => finish(null));
    stream.once('close', () => finish(null));
  });
}

export function oauthError(error: string, description?: string): { error: string; error_description?: string } {
  return description === undefined ? { error } : { error, error_description: description };
}

/** `uri` with each defined value set as a query parameter; an existing query is kept. */
export function redirectWith(uri: string, params: Record<string, string | undefined>): string {
  const url = new URL(uri);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined) url.searchParams.set(key, value);
  }
  return url.toString();
}

/** The credential after `Bearer ` (scheme case-insensitive) in `authorization`, or null. */
export function bearerOf(req: http.IncomingMessage): string | null {
  const header = req.headers.authorization;
  if (header === undefined) return null;
  const match = /^Bearer +(\S+) *$/i.exec(header);
  return match === null ? null : match[1]!;
}

/** True only when the request carries an `origin` header exactly equal to `origin`. */
export function isSameOrigin(req: http.IncomingMessage, origin: string): boolean {
  return req.headers.origin === origin;
}

/** The flow id and nonce from the `__Host-odg_flow` cookie; both must be 32 lowercase hex. */
export function readFlowCookie(req: http.IncomingMessage): { flowId: string; nonce: string } | null {
  const header = req.headers.cookie;
  if (header === undefined) return null;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1 || part.slice(0, eq).trim() !== FLOW_COOKIE_NAME) continue;
    const value = part.slice(eq + 1).trim();
    const dot = value.indexOf('.');
    if (dot === -1) return null;
    const flowId = value.slice(0, dot);
    const nonce = value.slice(dot + 1);
    if (!HEX32_RE.test(flowId) || !HEX32_RE.test(nonce)) return null;
    return { flowId, nonce };
  }
  return null;
}

/** The `Set-Cookie` value that binds a browser to one flow (G-6). */
export function flowCookie(flowId: string, nonce: string): string {
  return `${FLOW_COOKIE_NAME}=${flowId}.${nonce}; Secure; HttpOnly; SameSite=Lax; Path=/; Max-Age=900`;
}
