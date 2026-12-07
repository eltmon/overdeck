/**
 * PAN-5492 W-2 (D-3, D-4): the one answer to "did this request come from the public
 * internet, and how?". A leaf module: `dashboard-auth.ts`, the request gate, the public
 * MCP middleware and the routes all import it, so it must never import any of them.
 *
 * Three public ingresses exist:
 *   - `relay`: the overdeck.ai relay forwarded a TLS connection and this dashboard
 *     terminated it. The decrypted socket is tagged with `markRelaySocket` before HTTP
 *     sees it, with the public client's IP from the relay's `open` frame.
 *   - `gateway` (PAN-6240): the same, for a stream the relay's shared-address gateway
 *     (mcp.overdeck.ai) opened (`open.via: "gateway"`); the tag carries `via: 'gateway'`.
 *     A gateway socket is still a relay socket (`isRelaySocket`), so every relay refusal
 *     applies to it too.
 *   - `funnel`: Tailscale Funnel terminated TLS and forwarded to 127.0.0.1 with the
 *     `Tailscale-Funnel-Request` header (tailscaled deletes any client-sent copy).
 *
 * The tag wins over every header. A relay visitor controls every header inside its TLS
 * connection, so it can send `Tailscale-Funnel-Request`, `X-Forwarded-For` or a Traefik
 * marker. Every trust decision reads the tag first (NFR-1), and a relay socket never
 * reports a peer address: its `remoteAddress` stays `undefined`.
 */
import type { IncomingHttpHeaders, IncomingMessage } from 'node:http';

import type { HttpServerRequest } from 'effect/unstable/http';

import type { PublicIngress } from '../../lib/mcp/public-mcp.js';
import { getHeaderFromMap, type HeaderMap } from './routes/origin-validation.js';

export type { PublicIngress } from '../../lib/mcp/public-mcp.js';

export interface RelaySocketTag {
  /** The public client's IP, from the relay's `open` frame. Never copied into `remoteAddress`. */
  clientIp: string;
  /** PAN-6240: `gateway` for a stream the shared-address gateway opened, else `passthrough`. */
  via: 'passthrough' | 'gateway';
}

const relaySockets = new WeakMap<object, RelaySocketTag>();

/** Tag a decrypted relay socket. Call it before the socket reaches the HTTP server. `via` defaults to `passthrough`. */
export function markRelaySocket(socket: object, tag: { clientIp: string; via?: RelaySocketTag['via'] }): void {
  relaySockets.set(socket, { clientIp: tag.clientIp, via: tag.via ?? 'passthrough' });
}

/** The tag of a relay socket, or null. A non-object is never a relay socket. */
export function relayTagOf(socket: unknown): RelaySocketTag | null {
  if (typeof socket !== 'object' || socket === null) return null;
  return relaySockets.get(socket) ?? null;
}

export function isRelaySocket(socket: unknown): boolean {
  return relayTagOf(socket) !== null;
}

/** True when the request carries Tailscale Funnel's header. Use it only where no socket exists. */
export function hasFunnelHeader(headers: HeaderMap): boolean {
  return getHeaderFromMap(headers, 'tailscale-funnel-request') !== undefined;
}

/** The Node socket behind an Effect request, read as `channelOfRequest` does; undefined for `fromWeb` requests. */
export function socketOfRequest(request: HttpServerRequest.HttpServerRequest): unknown {
  const source = (request as { source?: unknown }).source;
  if (typeof source !== 'object' || source === null || !('socket' in source)) return undefined;
  return (source as Pick<IncomingMessage, 'socket'>).socket;
}

function relayIngressOf(socket: unknown): 'relay' | 'gateway' | null {
  const tag = relayTagOf(socket);
  if (tag === null) return null;
  return tag.via === 'gateway' ? 'gateway' : 'relay';
}

/**
 * `relay` (or `gateway`, PAN-6240) for a tagged relay socket whatever its headers, `funnel` for
 * Funnel's header, else null.
 */
export function publicIngressOf(request: HttpServerRequest.HttpServerRequest): PublicIngress | null {
  const relay = relayIngressOf(socketOfRequest(request));
  if (relay !== null) return relay;
  return hasFunnelHeader(request.headers as HeaderMap) ? 'funnel' : null;
}

/** `publicIngressOf` for a raw Node request (handlers that run before the Effect app). */
export function publicIngressOfIncoming(req: { headers: IncomingHttpHeaders; socket: unknown }): PublicIngress | null {
  const relay = relayIngressOf(req.socket);
  if (relay !== null) return relay;
  return hasFunnelHeader(req.headers) ? 'funnel' : null;
}

/**
 * The public client's IP: the relay tag's `clientIp` for a relay request (never
 * `x-forwarded-for`, which the visitor controls), the first `x-forwarded-for` entry
 * for a Funnel request, else `unknown`.
 */
export function publicClientIp(request: HttpServerRequest.HttpServerRequest): string {
  const tag = relayTagOf(socketOfRequest(request));
  if (tag !== null) return tag.clientIp;
  if (!hasFunnelHeader(request.headers as HeaderMap)) return 'unknown';
  const first = getHeaderFromMap(request.headers as HeaderMap, 'x-forwarded-for')?.split(',')[0]?.trim();
  return first ? first : 'unknown';
}
