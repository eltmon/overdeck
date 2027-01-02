import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { BlockList, isIP } from 'node:net';
import { networkInterfaces, type NetworkInterfaceInfo } from 'node:os';

import { Option } from 'effect';
import { HttpServerRequest, HttpServerResponse } from 'effect/http';

import { CONNECTOR_SCOPE_CHOICES, scopeSatisfies, verifyAccessToken, type AccessTokenScope, type MachineAccess } from '../../../lib/access-tokens.js';
import { effectiveScopes, LINK_ACTOR_HEADER, LINK_CEILING_HEADER, type LinkActor, parseLinkActor } from '../../../lib/anywhere/link-actor.js';
import { dashboardCsrfTokenFor, getInternalToken, INTERNAL_TOKEN_HEADER } from '../../../lib/internal-token.js';
import { readRemoteAccessConfig } from '../../../lib/remote-access/config.js';
import { isTrialProcess } from '../../../lib/trial/identity.js';
import { type ChannelMarker, channelOfRequest } from '../channel-peer.js';
import { jsonResponse } from '../http-helpers.js';
import { dashboardRunsInContainer, ensureManagedTraefikIdentity, managedTraefikIdentity, type ManagedTraefikIdentity } from '../managed-traefik-identity.js';
import { publicIngressOf, publicIngressOfIncoming, socketOfRequest } from '../public-ingress.js';
import { canonicalIp, isIsolatedPeerSelfAuthRoute, isPeerRuleFreeSurface, isSocketMarkedIsolated, markIsolatedPeer, type PeerSocket } from '../isolated-peer.js';
import { agentIsolationEnabled } from '../../../lib/agent-isolation/config.js';
import { phoneMayUseBrowserRoute } from '../phone-browser-access.js';
import { gatePathname, gatePathnameCased, requiredScopeFor } from '../route-scopes.js';
import { auditMemberRouteRefusal, TEAM_ROUTE_NOT_SHARED_BODY, teamMemberFence } from '../team-member-fence.js';
import { getHeaderFromMap, getTrustedOrigins, normalizeOrigin, type HeaderMap } from './origin-validation.js';

/** Cookies ignore ports, so a trial (PAN-8467) with the same names would sign the person's own page out. */
const COOKIE_SUFFIX = isTrialProcess() ? '_trial' : '';
export const DASHBOARD_SESSION_COOKIE = `overdeck_session${COOKIE_SUFFIX}`;
/** A paired device's own revocable `odk_` session (PAN-3762). */
export const DASHBOARD_DEVICE_COOKIE = `overdeck_device${COOKIE_SUFFIX}`;
export const DASHBOARD_CSRF_HEADER = 'x-overdeck-csrf-token';
// Session cookie lifetime. Without Max-Age the cookie was a *session* cookie that
// died when the browser fully closed — so a reopened tab on a trusted origin had
// no cookie, its mint 401'd, and every mutation failed with "CSRF token
// unavailable" until the operator re-bootstrapped via the one-time URL token.
// A 30-day rolling expiry means the operator bootstraps once per browser.
const DASHBOARD_SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 30;

let browserSessionToken: string | undefined;
let browserCsrfToken: string | undefined;

export function _resetDashboardSessionTokenForTests(): void {
  browserSessionToken = undefined;
  browserCsrfToken = undefined;
}

function getDashboardSessionToken(): string {
  if (browserSessionToken) return browserSessionToken;
  const override = process.env['OVERDECK_DASHBOARD_SESSION_TOKEN'];
  if (override) {
    browserSessionToken = override;
    return browserSessionToken;
  }
  // Derive a stable session token from the persisted internal token so the
  // browser's session cookie survives dashboard restarts. Without this the
  // token was random per-process, so every restart invalidated open tabs'
  // cookies — and a plain refresh could no longer re-mint, since the one-time
  // bootstrap hash token is already consumed on first load. Falls back to a
  // random token only when no internal token is configured, in which case the
  // auth gate already 503s before the session token is ever consulted.
  const internal = getInternalToken();
  browserSessionToken = internal
    ? createHmac('sha256', internal).update('overdeck-dashboard-session-v1').digest('base64url')
    : randomBytes(32).toString('base64url');
  return browserSessionToken;
}

export function dashboardCsrfToken(): string {
  if (browserCsrfToken) return browserCsrfToken;
  const override = process.env['OVERDECK_DASHBOARD_CSRF_TOKEN'];
  if (override) {
    browserCsrfToken = override;
    return browserCsrfToken;
  }
  // Same restart-survival derivation as the session token above: the frontend
  // caches this token once per page load (wsTransport session mint), so a
  // random-per-process value 403'd every mutation from open tabs after each
  // dashboard restart — and the flywheel restarts the dashboard on every
  // post-merge deploy. Distinct context string keeps it independent of the
  // session token. The supervisor derives the same value (PAN-5714).
  const internal = getInternalToken();
  browserCsrfToken = internal ? dashboardCsrfTokenFor(internal) : randomBytes(32).toString('base64url');
  return browserCsrfToken;
}

function getHeader(
  request: HttpServerRequest.HttpServerRequest,
  name: string,
): string | undefined {
  return getHeaderFromMap(request.headers as HeaderMap, name);
}

function constantTimeTokenEqual(provided: string | undefined, expected: string): boolean {
  if (!provided) return false;
  const providedHash = createHash('sha256').update(provided).digest();
  const expectedHash = createHash('sha256').update(expected).digest();
  return timingSafeEqual(providedHash, expectedHash);
}

function cookieValue(cookieHeader: string | undefined, name: string): string | undefined {
  if (!cookieHeader) return undefined;
  for (const part of cookieHeader.split(';')) {
    const [rawKey, ...rawValue] = part.trim().split('=');
    if (rawKey !== name) continue;
    try {
      return decodeURIComponent(rawValue.join('='));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

export function dashboardSessionCookieHeader(options: { secure?: boolean } = {}): string {
  const secure = options.secure ? '; Secure' : '';
  return `${DASHBOARD_SESSION_COOKIE}=${encodeURIComponent(getDashboardSessionToken())}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${DASHBOARD_SESSION_MAX_AGE_SECONDS}${secure}`;
}

/** Same attributes as the root session cookie; the value is the device's `odk_` token. */
export function dashboardDeviceCookieHeader(token: string, options: { secure?: boolean } = {}): string {
  const secure = options.secure ? '; Secure' : '';
  return `${DASHBOARD_DEVICE_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${DASHBOARD_SESSION_MAX_AGE_SECONDS}${secure}`;
}

function bearerToken(headers: HeaderMap): string | undefined {
  const authorization = getHeaderFromMap(headers, 'authorization');
  if (!authorization) return undefined;
  const [scheme, token] = authorization.split(/\s+/);
  return scheme?.toLowerCase() === 'bearer' && token ? token : undefined;
}

export function hasDashboardInternalTokenHeaders(headers: HeaderMap): boolean {
  const expected = getInternalToken();
  if (!expected) return false;

  const internalHeader = getHeaderFromMap(headers, INTERNAL_TOKEN_HEADER);
  if (constantTimeTokenEqual(internalHeader, expected)) return true;

  const authorization = getHeaderFromMap(headers, 'authorization');
  if (authorization) {
    const [scheme, token] = authorization.split(/\s+/);
    if (scheme?.toLowerCase() === 'bearer' && constantTimeTokenEqual(token, expected)) return true;
  }

  return false;
}

export function hasDashboardInternalToken(request: HttpServerRequest.HttpServerRequest): boolean {
  return hasDashboardInternalTokenHeaders(request.headers as HeaderMap);
}

/**
 * Who a request authenticates as. `internal-token` and `root-session` are root
 * credentials and imply `admin`. `device`, `token`, `machine` and `phone` are
 * registry credentials: they carry their record's scopes and are revocable. A
 * `machine` credential (PAN-4645) exists only inside a link-mode secure
 * channel bound to its key; `scopes` are already narrowed by the actor
 * stamp's ceiling. A `phone` credential (PAN-4835) likewise exists only
 * inside a link-mode channel bound to its `phoneKey`, carries its record's
 * scopes unnarrowed (a phone sends no actor stamp or ceiling header), and
 * never carries `admin` or `forward`. A `connector` credential (PAN-4927 D-17)
 * exists only inside a link-mode channel bound to its `connectorKey` and carries
 * only the record's scopes that are in `CONNECTOR_SCOPE_CHOICES`. A `member`
 * credential (PAN-630) is a teammate's dashboard access: it resolves only on a
 * plain socket, from the device cookie or the Bearer header, and carries no
 * scopes (`scopes` is always `[]`); the team ACLs judge it, never a scope.
 */
export type DashboardCredential =
  | { kind: 'internal-token' }
  | { kind: 'root-session' }
  | { kind: 'device'; deviceId: string; scopes: AccessTokenScope[] }
  | { kind: 'token'; tokenId: string; scopes: AccessTokenScope[]; agentId?: string; agentKind?: 'agent' | 'conversation'; role?: string; oauthClientId?: string; publicIngress?: 'gateway' }
  | { kind: 'machine'; tokenId: string; environmentId: string; scopes: AccessTokenScope[]; actor: LinkActor; access: MachineAccess }
  | { kind: 'phone'; tokenId: string; clientId: string; phoneKey: string; scopes: AccessTokenScope[] }
  | { kind: 'connector'; tokenId: string; clientId: string; connectorKey: string; scopes: AccessTokenScope[] }
  | { kind: 'member'; tokenId: string; userId: string; orgId: string; login: string; scopes: AccessTokenScope[] };

/** The scopes a credential grants: `['admin']` for root credentials, else the record's scopes (`[]` for a member). */
export function credentialScopes(credential: DashboardCredential): readonly string[] {
  return credential.kind === 'internal-token' || credential.kind === 'root-session' ? ['admin'] : credential.scopes;
}

/** The `odk_` token a request presents: the device cookie, else an `Authorization: Bearer` header. */
export function dashboardDeviceTokenFromHeaders(headers: HeaderMap): string | undefined {
  return cookieValue(getHeaderFromMap(headers, 'cookie'), DASHBOARD_DEVICE_COOKIE) ?? bearerToken(headers);
}

/**
 * Resolve the credential a request presents. `channel` is the secure-channel
 * marker of the request's socket (D-4645-9): inside a channel only a `machine`
 * record bound to the channel's remote key, or a `phone` record bound to its
 * `phoneKey` (PAN-4835 FR-3), resolves, from the Bearer header; the internal
 * token, the root session, device cookies and `token` bearers all resolve to
 * `null` there (NFR-2). On a plain socket a `machine` or `phone` record never
 * resolves. (`verifyAccessToken` stamps `lastUsedAt` before this check, so a
 * refused machine or phone presentation still updates the timestamp; harmless.)
 * A `connector` record resolves the same way as a phone, bound to its
 * `connectorKey`, and never on a plain socket (PAN-4927 D-17). A `member`
 * record (PAN-630) resolves only on a plain socket, from the device cookie or
 * the Bearer header, always with `scopes: []`; inside a channel it is `null`.
 */
export function resolveDashboardCredential(headers: HeaderMap, channel: ChannelMarker | null = null): DashboardCredential | null {
  if (channel !== null) {
    if (channel.mode !== 'link') return null;
    const verified = verifyAccessToken(bearerToken(headers));
    if (!verified.ok) return null;
    const { record } = verified;
    if (record.kind === 'phone') {
      if (record.phoneKey !== channel.remoteKeyHex || !record.clientId) return null;
      return { kind: 'phone', tokenId: record.id, clientId: record.clientId, phoneKey: record.phoneKey, scopes: record.scopes };
    }
    if (record.kind === 'connector') {
      if (record.connectorKey !== channel.remoteKeyHex || !record.clientId) return null;
      // PAN-4927 D-5: only the connector choices count, even on a hand-edited record.
      const scopes = record.scopes.filter((scope) => CONNECTOR_SCOPE_CHOICES.includes(scope));
      return { kind: 'connector', tokenId: record.id, clientId: record.clientId, connectorKey: record.connectorKey, scopes };
    }
    if (record.kind !== 'machine' || record.machineKey !== channel.remoteKeyHex || !record.environmentId || !record.access) return null;
    const { actor, ceiling } = parseLinkActor(
      getHeaderFromMap(headers, LINK_ACTOR_HEADER),
      getHeaderFromMap(headers, LINK_CEILING_HEADER),
      record.access,
    );
    return {
      kind: 'machine',
      tokenId: record.id,
      environmentId: record.environmentId,
      scopes: effectiveScopes(record.scopes, ceiling),
      actor,
      access: record.access,
    };
  }
  if (hasDashboardInternalTokenHeaders(headers)) return { kind: 'internal-token' };
  const cookie = getHeaderFromMap(headers, 'cookie');
  if (constantTimeTokenEqual(cookieValue(cookie, DASHBOARD_SESSION_COOKIE), getDashboardSessionToken())) {
    return { kind: 'root-session' };
  }
  const cookieToken = cookieValue(cookie, DASHBOARD_DEVICE_COOKIE);
  const verified = verifyAccessToken(cookieToken ?? bearerToken(headers));
  if (!verified.ok) return null;
  const { record } = verified;
  // PAN-4645 D-4645-9: a machine token authenticates only inside its channel.
  if (record.kind === 'machine') return null;
  // PAN-4835 FR-3: a phone token authenticates only inside its link channel.
  if (record.kind === 'phone') return null;
  // PAN-4927 D-17: a connector token authenticates only inside its link channel.
  if (record.kind === 'connector') return null;
  // PAN-630: a teammate's member credential, from the cookie or the Bearer header. It never carries scopes.
  if (record.kind === 'member') {
    if (!record.memberUserId || !record.orgId || !record.memberLogin) return null;
    return { kind: 'member', tokenId: record.id, userId: record.memberUserId, orgId: record.orgId, login: record.memberLogin, scopes: [] };
  }
  if (record.kind === 'token') {
    // PAN-2351 D-9: a token authenticates only from the Bearer header.
    // PAN-4927 D-6: an agent token also names its agent; a plain token keeps the three keys.
    // PAN-4945: an OAuth token also names its client. PAN-6240 D-8: and a gateway sign-in its ingress.
    return cookieToken === undefined
      ? { kind: 'token', tokenId: record.id, scopes: record.scopes, ...(record.agentId ? { agentId: record.agentId, agentKind: record.agentKind, role: record.role } : {}),
          ...(record.oauthClientId ? { oauthClientId: record.oauthClientId } : {}),
          ...(record.publicIngress === 'gateway' ? { publicIngress: 'gateway' as const } : {}) }
      : null;
  }
  // A record with no kind is a device (PAN-2351 FR-10).
  return { kind: 'device', deviceId: record.id, scopes: record.scopes };
}

/** `resolveDashboardCredential` for a request, reading the channel marker from its socket. */
export function resolveRequestCredential(request: HttpServerRequest.HttpServerRequest): DashboardCredential | null {
  return resolveDashboardCredential(request.headers as HeaderMap, channelOfRequest(request));
}

export function hasDashboardAuthHeaders(headers: HeaderMap): boolean {
  return resolveDashboardCredential(headers) !== null;
}

export function hasDashboardAuth(request: HttpServerRequest.HttpServerRequest): boolean {
  return resolveRequestCredential(request) !== null;
}

function hasContentType(headers: HeaderMap, expected: string): boolean {
  const contentType = getHeaderFromMap(headers, 'content-type');
  if (!contentType) return false;
  const [mime] = contentType.toLowerCase().split(';');
  return mime.trim() === expected;
}

function hasTrustedExactOrigin(headers: HeaderMap): boolean {
  const origin = getHeaderFromMap(headers, 'origin');
  if (!origin) return false;
  const normalized = normalizeOrigin(origin);
  return !!normalized && getTrustedOrigins().includes(normalized);
}

function hasValidCsrfToken(headers: HeaderMap): boolean {
  return constantTimeTokenEqual(getHeaderFromMap(headers, DASHBOARD_CSRF_HEADER), dashboardCsrfToken());
}

/**
 * `contentType` (default `application/json`) is the one body type the route accepts.
 * Neither JSON nor `application/octet-stream` is CORS-safelisted, so a cross-site
 * page cannot send either without a preflight (PAN-5188 D-5).
 */
export function rejectUnsafeDashboardMutationRequest(
  request: HttpServerRequest.HttpServerRequest,
  options: { contentType?: string } = {},
): HttpServerResponse.HttpServerResponse | null {
  const authError = rejectUnauthorizedDashboardRequest(request);
  if (authError) return authError;

  const headers = request.headers as HeaderMap;
  const contentType = options.contentType ?? 'application/json';
  if (!hasContentType(headers, contentType)) {
    return jsonResponse({ error: `Content-Type must be ${contentType}` }, { status: 400 });
  }

  // Header-borne credentials cannot be sent by a cross-site form, so they skip
  // the Origin and CSRF checks (PAN-2351 FR-9). A token never arrives by cookie.
  // A phone's bearer rides a Noise-authenticated channel (PAN-4823 D-4), so it skips them too.
  // A connector's bearer rides a Noise-authenticated channel too (PAN-4927 D-17).
  const credentialKind = resolveRequestCredential(request)?.kind;
  if (credentialKind === 'internal-token' || credentialKind === 'token' || credentialKind === 'phone' || credentialKind === 'connector') return null;
  // PAN-630 D-22: a member's Bearer header is header-borne like a token; a member's device cookie is not.
  if (credentialKind === 'member' && cookieValue(getHeaderFromMap(headers, 'cookie'), DASHBOARD_DEVICE_COOKIE) === undefined) return null;

  const origin = getHeaderFromMap(headers, 'origin');
  if (origin && !hasTrustedExactOrigin(headers)) {
    return jsonResponse({ error: 'Invalid origin' }, { status: 403 });
  }
  if (!hasValidCsrfToken(headers)) {
    return jsonResponse({ error: 'Invalid CSRF token' }, { status: 403 });
  }
  return null;
}

function ipv4ToInt(value: string): number | null {
  const parts = value.split('.');
  if (parts.length !== 4) return null;
  let result = 0;
  for (const part of parts) {
    const octet = Number(part);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    result = ((result << 8) | octet) >>> 0;
  }
  return result;
}

/** RFC1918 private ranges — Docker bridges always fall inside one of these. */
function isRfc1918(ip: number): boolean {
  return (
    (ip & 0xff000000) >>> 0 === 0x0a000000 || // 10.0.0.0/8
    (ip & 0xfff00000) >>> 0 === 0xac100000 || // 172.16.0.0/12
    (ip & 0xffff0000) >>> 0 === 0xc0a80000    // 192.168.0.0/16
  );
}

/**
 * True when `addr` shares an RFC1918 subnet with one of THIS process's own
 * network interfaces. Used only when the dashboard itself runs inside a
 * container (an Overdeck dev or UAT stack): there the host Docker bridge is
 * invisible, and two peers legitimately mint — the host-local Traefik fronting
 * the stack (first hit live on the PAN-1737 UAT stack) and the stack's own Vite
 * frontend, whose `/api` proxy carries the page-host session mint. PAN-5697
 * narrowed only the host dashboard; this stays as wide as before. A peer inside one of the container's attached Docker-network
 * subnets can only be another container on those networks — the server
 * publishes no host port (Traefik labels only), so no LAN client can ever
 * present such an address. Only consulted when running inside a container.
 */
export function peerIsLocalContainerNetwork(
  addr: string,
  interfaces: NodeJS.Dict<NetworkInterfaceInfo[]>,
): boolean {
  const peer = ipv4ToInt(addr);
  if (peer === null) return false;
  for (const addrs of Object.values(interfaces)) {
    for (const info of addrs ?? []) {
      if (info.family !== 'IPv4' || info.internal) continue;
      const ifaceIp = ipv4ToInt(info.address);
      const mask = ipv4ToInt(info.netmask);
      if (ifaceIp === null || mask === null) continue;
      const network = (ifaceIp & mask) >>> 0;
      if (!isRfc1918(network)) continue;
      if (((peer & mask) >>> 0) === network) return true;
    }
  }
  return false;
}

function stripMappedPrefix(value: string): string {
  return value.startsWith('::ffff:') ? value.slice('::ffff:'.length) : value;
}

/**
 * PAN-5697: true only when the TCP peer IS the managed Traefik container and
 * the client Traefik accepted is on this machine. Pure for testability: the
 * identity ({@link managedTraefikIdentity}) is injected; `null` (Docker
 * unreadable) trusts nobody.
 *
 * Peer: one of Traefik's own addresses as Docker reports them. Any other
 * container on a Docker network — a workspace dev stack running a project's
 * code — is a stranger like a LAN peer and needs a credential, whatever
 * headers it sends.
 *
 * Forwarded client (PAN-4299): Traefik appends the IP it accepted the
 * connection from to X-Forwarded-For, so the LAST entry is the one a caller
 * cannot spoof. A local browser reaches Traefik through docker-proxy and shows
 * up as a gateway of one of Traefik's networks (the host's own address on that
 * bridge); a process inside Traefik's container would show as loopback. That
 * entry must EQUAL such an address — a container calling Traefik directly
 * shows up as its own bridge IP, which sits inside a bridge subnet but is no
 * gateway. Traefik always sets the header, so a peer without it is refused.
 */
export function peerIsManagedTraefikForLocalClient(
  peer: string,
  headers: HeaderMap,
  identity: ManagedTraefikIdentity | null,
): boolean {
  if (identity === null || !identity.addresses.has(stripMappedPrefix(peer))) return false;
  const forwardedFor = getHeaderFromMap(headers, 'x-forwarded-for');
  if (forwardedFor === undefined) return false;
  const client = stripMappedPrefix(forwardedFor.split(',').pop()?.trim() ?? '');
  return client === '127.0.0.1' || client === '::1' || identity.gateways.has(client);
}

// BlockList checks IPv4-mapped IPv6 addresses (`::ffff:127.0.0.1`) against the IPv4 rule.
const LOOPBACK_ADDRESSES = new BlockList();
LOOPBACK_ADDRESSES.addSubnet('127.0.0.0', 8, 'ipv4');
LOOPBACK_ADDRESSES.addAddress('::1', 'ipv6');

/**
 * PAN-6231: true when the request carries `X-Forwarded-For` and its last entry is not a
 * loopback address (`127.0.0.0/8`, `::1`, or an IPv4-mapped form of the first). A proxy
 * appends the address it accepted the connection from, so the last entry is the client
 * the nearest proxy saw and the one entry a caller cannot choose. An empty or unparseable
 * last entry counts as not loopback. False when the header is absent.
 */
function forwardedForNonLoopbackClient(headers: HeaderMap): boolean {
  const forwardedFor = getHeaderFromMap(headers, 'x-forwarded-for');
  if (forwardedFor === undefined) return false;
  const client = forwardedFor.split(',').pop()?.trim() ?? '';
  const family = isIP(client);
  if (family === 0) return true;
  return !LOOPBACK_ADDRESSES.check(client, family === 6 ? 'ipv6' : 'ipv4');
}

/** The request's TCP peer address, or '' when the transport did not report one. */
function requestPeerAddress(request: HttpServerRequest.HttpServerRequest): string {
  const remoteAddress = (request as { remoteAddress?: unknown }).remoteAddress;
  return remoteAddress && typeof remoteAddress === 'object' && '_tag' in remoteAddress
    ? Option.getOrElse(remoteAddress as Option.Option<string>, () => '')
    : typeof remoteAddress === 'string'
      ? remoteAddress
      : '';
}

/**
 * PAN-7030: true when this dashboard runs in a container and the TCP peer sits on one of the
 * container's own networks. Such a peer may be a proxy (Traefik, the stack's Vite frontend) for a
 * client on any machine, and a dashboard in a container cannot check which one.
 */
export function peerIsOnContainerNetwork(request: HttpServerRequest.HttpServerRequest): boolean {
  return dashboardRunsInContainer()
    && peerIsLocalContainerNetwork(stripMappedPrefix(requestPeerAddress(request)), networkInterfaces());
}

/**
 * PAN-6283: the address of a direct caller (no Funnel, no relay) for the MCP sign-in card:
 * the TCP peer without its IPv4-mapped prefix, or, when a loopback peer or the managed Traefik
 * forwards for someone, the last X-Forwarded-For entry (the one that proxy appended). Never
 * anything but an IP address or 'unknown'.
 */
export function directCallerIp(request: HttpServerRequest.HttpServerRequest): string {
  const peer = stripMappedPrefix(requestPeerAddress(request));
  // PAN-7030: a container-network peer's address is its own, not the client's it may forward for.
  if (peer === '' || peerIsOnContainerNetwork(request)) return 'unknown';
  const proxy = peer === '127.0.0.1' || peer === '::1' || managedTraefikIdentity()?.addresses.has(peer) === true;
  if (proxy) {
    const forwardedFor = getHeaderFromMap(request.headers as HeaderMap, 'x-forwarded-for');
    if (forwardedFor !== undefined) {
      const last = stripMappedPrefix(forwardedFor.split(',').pop()?.trim() ?? '');
      return isIP(last) !== 0 ? last : 'unknown';
    }
  }
  return isIP(peer) !== 0 ? peer : 'unknown';
}

/** PAN-6283 D-6b: true when the TCP peer is a loopback address (127.0.0.0/8, ::1, or an IPv4-mapped form). */
export function peerIsLoopback(request: HttpServerRequest.HttpServerRequest): boolean {
  const peer = requestPeerAddress(request);
  const family = isIP(peer);
  return family !== 0 && LOOPBACK_ADDRESSES.check(peer, family === 6 ? 'ipv6' : 'ipv4');
}

/**
 * Refresh the managed Traefik identity this request's trust check will read.
 * Await it before {@link isTrustedLocalCaller} or {@link isLoopbackPeer} on any
 * path that runs ahead of the remote request gate middleware (which awaits it).
 */
export function ensurePeerIdentityFresh(request: HttpServerRequest.HttpServerRequest): Promise<void> {
  // PAN-6136 D-3/D-5: a peer-rule-free surface decides nothing from the mark, so it is not resolved (and not recorded).
  const isolated = isPeerRuleFreeSurface(request.method, request.url) ? Promise.resolve() : resolveIsolatedLoopbackPeer(request);
  return Promise.all([ensureManagedTraefikIdentity(requestPeerAddress(request)), isolated]).then(() => undefined);
}

/** The path the gate judges and the router runs (never a URL parser's reading of it); '' when the gate refuses it. */
function requestPathname(request: { url?: string }): string {
  return gatePathname(request.url ?? '/') ?? '';
}

/** PAN-5754 D-10: a peer-rule exception route (its handler checks its own non-dashboard secret). */
function isPeerRuleExempt(request: HttpServerRequest.HttpServerRequest): boolean {
  return isIsolatedPeerSelfAuthRoute(request.method, requestPathname(request), request.headers as HeaderMap);
}

/**
 * PAN-7048: true when a process on this machine can have opened a connection from `address`: any
 * loopback address, or an address of one of its interfaces, however it is spelled (`canonicalIp`).
 */
export function isOwnMachineAddress(
  address: string,
  interfaces: () => NodeJS.Dict<NetworkInterfaceInfo[]> = networkInterfaces,
): boolean {
  const ip = canonicalIp(address);
  const family = isIP(ip);
  if (family === 0) return false;
  if (LOOPBACK_ADDRESSES.check(ip, family === 6 ? 'ipv6' : 'ipv4')) return true;
  return Object.values(interfaces()).some((entries) => entries?.some((entry) => canonicalIp(entry.address) === ip));
}

/**
 * PAN-7023: true when the server knows this request comes from an isolated agent: its process tree
 * owns the connection, or it arrived on the agent socket. Read after {@link ensurePeerIdentityFresh}.
 */
export function isFromIsolatedPeer(request: HttpServerRequest.HttpServerRequest): boolean {
  return isSocketMarkedIsolated(socketOfRequest(request));
}

/**
 * PAN-5754 D-10: for a peer on this machine with no credential, resolve (once per connection)
 * whether an isolated agent's process tree owns the connection; localPeerKind reads the mark.
 * The rule runs only while `agents.isolation.enabled` is on (PAN-6136 D-1): with the switch off
 * nothing is isolated, so it records no mark and reads neither the roots nor /proc.
 */
async function resolveIsolatedLoopbackPeer(request: HttpServerRequest.HttpServerRequest): Promise<void> {
  // PAN-6136 D-1: with the switch off nothing is isolated, so the rule decides nothing.
  if (!agentIsolationEnabled()) return;
  const socket = socketOfRequest(request);
  if (typeof socket !== 'object' || socket === null) return;
  if (isPeerRuleExempt(request) || resolveRequestCredential(request) !== null) return;
  // PAN-7023: also a connection to one of this machine's own addresses, which an isolated agent can open too.
  if (!isOwnMachineAddress(requestPeerAddress(request))) return;
  await markIsolatedPeer(socket as object & PeerSocket);
}

/**
 * A request we trust to mint a session because it originated from this machine —
 * the local browser hitting the dashboard directly (127.0.0.1), or a local
 * browser on overdeck.localhost through the managed Traefik. In Docker, that
 * Traefik reaches the host server from a Docker-bridge IP (e.g. 172.23.0.2), NOT
 * 127.0.0.1, so a literal-loopback check alone silently breaks the zero-step
 * bootstrap for every overdeck.localhost user — their session mint 401s and no
 * cookie is ever set.
 *
 * This is the auto-bootstrap that removes the manual one-time #overdeck_token
 * step: any browser on overdeck.localhost gets a session with no user action. It is
 * NOT a security downgrade for the LAN or for other containers: the raw API
 * ports bind 0.0.0.0, but a direct LAN hit has a non-loopback peer, and any
 * container other than the managed Traefik is not that Traefik (PAN-5697). The
 * peer is read from the TCP socket (request.remoteAddress); a Traefik peer must
 * also carry a local forwarded client ({@link peerIsManagedTraefikForLocalClient}).
 */
export function isLoopbackPeer(request: HttpServerRequest.HttpServerRequest): boolean {
  return localPeerKind(request) !== null;
}

/**
 * How a local peer reached the server, or `null` for a non-local peer:
 * `loopback` (a literal 127.0.0.1/::1 socket), `traefik` (the managed Traefik
 * forwarding a client on this machine to the host dashboard), or `container`
 * (a peer on the attached networks of a dashboard that runs in a container).
 */
function localPeerKind(request: HttpServerRequest.HttpServerRequest): 'loopback' | 'traefik' | 'container' | null {
  // PAN-5492 NFR-1: a relay socket (gateway included, PAN-6240) is a public visitor, whatever address it reports.
  const ingress = publicIngressOf(request);
  if (ingress === 'relay' || ingress === 'gateway') return null;
  // PAN-5754: a request carrying an agent token is judged by that token, whatever its peer
  // (a local process that relays an agent's request is not a local caller).
  if (carriesAgentToken(request)) return null;
  const raw = requestPeerAddress(request);
  if (!raw) return null;
  // Node reports dual-stack IPv4 peers as IPv4-mapped IPv6 (::ffff:a.b.c.d).
  const addr = stripMappedPrefix(raw);
  // PAN-5754 D-10: a connection owned by an isolated agent's process tree is not local.
  if (addr === '127.0.0.1' || addr === '::1') return isSocketMarkedIsolated(socketOfRequest(request)) && !isPeerRuleExempt(request) ? null : 'loopback';
  if (dashboardRunsInContainer()) return peerIsLocalContainerNetwork(addr, networkInterfaces()) ? 'container' : null;
  if (!peerIsManagedTraefikForLocalClient(addr, request.headers as HeaderMap, managedTraefikIdentity())) return null;
  // PAN-5754 D-11: an isolated agent reaches Traefik through the sandbox proxy at a bridge
  // gateway, so while isolation is on an uncredentialed Traefik-forwarded request is not local.
  return agentIsolationEnabled() ? null : 'traefik';
}

function carriesAgentToken(request: HttpServerRequest.HttpServerRequest): boolean {
  const credential = resolveRequestCredential(request);
  return credential?.kind === 'token' && typeof credential.agentId === 'string' && credential.agentId !== '';
}

/** PAN-5754 D-11: a Traefik-forwarded local client that isolation no longer trusts without a credential. */
function traefikTrustWithheld(request: HttpServerRequest.HttpServerRequest): boolean {
  if (dashboardRunsInContainer() || publicIngressOf(request) !== null) return false;
  const addr = stripMappedPrefix(requestPeerAddress(request));
  return addr !== '127.0.0.1' && addr !== '::1'
    && peerIsManagedTraefikForLocalClient(addr, request.headers as HeaderMap, managedTraefikIdentity())
    && agentIsolationEnabled();
}

export const ISOLATION_SIGN_IN = {
  error: 'sign in: open http://localhost:<port> on this machine, or use a #overdeck_token= link from `pan serve`',
  code: 'isolation-sign-in',
} as const;

/**
 * THE answer to "is this a browser or process on this machine?" — used by the
 * session mint and the remote request gate, so they never disagree (PAN-5344).
 *
 * A literal-loopback peer that forwards for a client off this machine is never
 * local, whatever the toggle says (PAN-6231): a host-local proxy that names its
 * client (the `pan dev` UI server's `/api` and `/ws` proxy, Tailscale Serve,
 * cloudflared) appends that client to `X-Forwarded-For`, and a last entry that
 * is not loopback is a visitor from another machine
 * ({@link forwardedForNonLoopbackClient}).
 *
 * `dashboard.require_token_mint` (set by hand, or on by itself with remote
 * access, D-4645-12) distrusts every other *forwarded* request, never a local
 * one: under the toggle a loopback peer carrying `X-Forwarded-For` with a
 * loopback last entry, `X-Forwarded-Host` or `Forwarded` is refused as well.
 * Everything else that is verifiably local stays trusted whatever the toggle says:
 *   - a loopback peer with no forwarding header (a browser on localhost:3011);
 *   - the managed Traefik container whose rightmost `X-Forwarded-For` is local
 *     (a browser on overdeck.localhost; Traefik strips client-sent forwarding
 *     headers and appends the peer it accepted).
 * A public request (Tailscale Funnel or the overdeck.ai relay, PAN-5492) is never local. No other
 * Docker container is local (PAN-5697): it needs a credential.
 */
export function isTrustedLocalCaller(request: HttpServerRequest.HttpServerRequest): boolean {
  const headers = request.headers as HeaderMap;
  if (publicIngressOf(request) !== null) return false;
  const kind = localPeerKind(request);
  if (kind === null) return false;
  if (!hasProxyForwardingHeader(headers)) return true;
  // PAN-6231: a loopback peer forwarding for a client that is not on this machine.
  if (kind === 'loopback' && forwardedForNonLoopbackClient(headers)) return false;
  if (!readRemoteAccessConfig().requireTokenMint) return true;
  return kind === 'traefik';
}

/** PAN-5649: isTrustedLocalCaller for a raw Node request (host-dispatched handlers that run before the Effect app). */
export function isTrustedLocalNodeRequest(request: { headers: IncomingHttpHeaders; socket: object & { remoteAddress?: string } }): boolean {
  // PAN-5492: the substitute request below has no socket, so the relay tag is read here.
  if (publicIngressOfIncoming(request) !== null) return false;
  return isTrustedLocalCaller({ headers: request.headers, remoteAddress: request.socket.remoteAddress ?? '', source: { socket: request.socket } } as unknown as HttpServerRequest.HttpServerRequest);
}

/** PAN-5754: {@link isTrustedLocalNodeRequest} after resolving the peer rule for the raw request's connection. */
export async function isTrustedLocalNodeRequestAsync(request: { headers: IncomingHttpHeaders; socket: object & { remoteAddress?: string }; method?: string; url?: string }): Promise<boolean> {
  await resolveIsolatedLoopbackPeer({ headers: request.headers, remoteAddress: request.socket.remoteAddress ?? '', source: { socket: request.socket }, method: request.method ?? 'GET', url: request.url ?? '/' } as unknown as HttpServerRequest.HttpServerRequest);
  return isTrustedLocalNodeRequest(request);
}

/**
 * True when a reverse proxy forwarded the request. A local proxy (Tailscale
 * Serve, cloudflared, Traefik) makes every visitor look like a loopback peer,
 * so these headers mark a loopback request that did not start on this machine.
 */
export function hasProxyForwardingHeader(headers: HeaderMap): boolean {
  return ['x-forwarded-for', 'x-forwarded-host', 'forwarded'].some((name) => getHeaderFromMap(headers, name) !== undefined);
}

export function rejectUnauthorizedDashboardSessionMintRequest(
  request: HttpServerRequest.HttpServerRequest,
  channel: ChannelMarker | null = channelOfRequest(request),
): HttpServerResponse.HttpServerResponse | null {
  const expected = getInternalToken();
  if (!expected) {
    return jsonResponse({ error: 'dashboard session token not configured' }, { status: 503 });
  }
  // PAN-4645 NFR-2: no root credential is minted or honoured over a machine
  // channel, whatever headers it carries (H3).
  if (channel !== null) return jsonResponse({ error: 'unauthorized' }, { status: 401 });
  // A browser on this machine always mints. With dashboard.require_token_mint
  // a forwarded loopback request is not local: a local reverse proxy makes a
  // remote visitor look like one (PAN-3762 D-3762-9, PAN-5344).
  if (!hasDashboardInternalToken(request) && !isTrustedLocalCaller(request)) {
    return jsonResponse(traefikTrustWithheld(request) ? ISOLATION_SIGN_IN : { error: 'unauthorized' }, { status: 401 });
  }
  return null;
}

export function rejectUnauthorizedDashboardRequest(
  request: HttpServerRequest.HttpServerRequest,
  channel: ChannelMarker | null = channelOfRequest(request),
): HttpServerResponse.HttpServerResponse | null {
  const expected = getInternalToken();
  if (!expected) {
    return jsonResponse({ error: 'dashboard session token not configured' }, { status: 503 });
  }
  const credential = resolveDashboardCredential(request.headers as HeaderMap, channel);
  if (!credential) {
    return jsonResponse({ error: 'unauthorized' }, { status: 401 });
  }
  // PAN-630 D-5, D-22: a member carries no scopes. It passes on a member route (the handler judges its team
  // role) and is refused everywhere else, with the one denied audit line (the gate never judged this path).
  if (credential.kind === 'member') {
    const casedPath = gatePathnameCased(request.url);
    if (casedPath !== null && !teamMemberFence(credential, request.method, casedPath)) return null;
    auditMemberRouteRefusal(credential, request.method, casedPath ?? '');
    return jsonResponse(TEAM_ROUTE_NOT_SHARED_BODY, { status: 403 });
  }
  // Defense in depth behind the remote request gate (PAN-2351 D-6): the same
  // route-scope table, derived from the request's own method and path.
  const scopes = credentialScopes(credential);
  if (scopeSatisfies(scopes, 'admin')) return null;
  const pathname = gatePathname(request.url);
  const required = pathname === null ? 'admin' : requiredScopeFor(request.method, pathname);
  // PAN-6051 D-1: the same kind-checked phone exception as the remote request gate.
  if (pathname !== null && phoneMayUseBrowserRoute(credential, request.method, pathname)) return null;
  if (!scopeSatisfies(scopes, required)) {
    return jsonResponse({ error: 'insufficient_scope', missingScope: required }, { status: 403 });
  }
  return null;
}
