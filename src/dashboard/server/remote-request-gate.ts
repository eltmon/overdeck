/**
 * The remote request gate (PAN-3762 FR-15, D-3762-8).
 *
 * The server binds 0.0.0.0, and many routes check only Origin, so a LAN peer
 * could call them with no credential. This one global middleware closes that:
 * every `/api/*` and `/events/*` request needs a dashboard credential unless it
 * comes from a trusted local caller or is on the unauthenticated allowlist.
 * Rules, in order:
 *
 *   0. A Tailscale Funnel request (header `Tailscale-Funnel-Request`, which
 *      tailscaled always overwrites) reaches only `POST /hooks/*`, the trigger
 *      delivery route; every other method and path gets 404, credential or
 *      not (PAN-4648 FR-9). Funnel proxies to 127.0.0.1, so without this rule
 *      a public request would look like the local operator. With
 *      `mcp.public.enabled` on (PAN-4947), it also reaches exactly the nine
 *      public MCP surfaces in `PUBLIC_MCP_SURFACES` (`src/lib/mcp/public-mcp.ts`),
 *      matched on the raw path.
 *  0a. An overdeck.ai relay request (a socket tagged by `markRelaySocket`, whatever
 *      its headers, PAN-5492) reaches only those nine surfaces, and only while
 *      `mcp.public.enabled`, `mcp.public.relay.enabled` and a valid relay hostname
 *      all hold (`isPublicIngressOpen('relay')`). Every other path, `POST /hooks/*`
 *      included, gets 404. The tag is read before any header, because a relay
 *      visitor can send the Funnel header itself. A socket the shared-address
 *      gateway opened (`gateway`, PAN-6240) follows the same rule and also needs
 *      `mcp.public.relay.shared` (`isPublicIngressOpen('gateway')`).
 *      Funnel and the machine's own relay address, but not the gateway, also pass the two
 *      addresses of an agent served over A2A (`isServedSurface`, PAN-8206), under the same
 *      switches. Their route then answers only for an agent published to the internet.
 *  0b. With `OVERDECK_PUBLIC_LINK_ONLY=1` (a linked Fly machine, PAN-4652
 *      FR-5), a request that is neither a secure-channel request nor a
 *      loopback peer without a proxy forwarding header gets 404 on every
 *      path, the static SPA included. The `/ws/link` upgrade is handled
 *      before this gate, so home still links in.
 *   1. The path is not under `/api/` or `/events/` (the static SPA): pass.
 *  1b. A browser request from another site gets 403 `{ "code": "cross-site" }`
 *      (PAN-5687 F-1): an `Origin` header that is not a trusted origin, or no
 *      `Origin` with `Sec-Fetch-Site: cross-site` or `same-site`. Every
 *      browser sends `Origin` on a cross-site POST, so this stops a web page
 *      from driving routes whose handler has no CSRF check. A request that
 *      carries `Authorization: Bearer` or the internal-token header is exempt: a
 *      browser cannot attach either cross-site without a preflight the server
 *      does not grant. CLI, hook and agent callers send no `Origin` and pass.
 *   2. `METHOD path` is on REMOTE_GATE_ALLOWLIST: pass.
 *   3. The request carries a dashboard credential. A teammate's member credential
 *      (PAN-630) carries no scopes: it passes only on the six member routes
 *      (`team-member-fence.ts` `MEMBER_ROUTES`), whose handlers judge it by team
 *      role, and gets 403 `{ "code": "team-route-not-shared" }` everywhere else,
 *      with one `denied` team audit line. A revoked member credential gets 401
 *      like any unknown token, also with one `denied` line (reason `revoked`).
 *      Any other credential passes when its scopes satisfy
 *      the route-scope table (`route-scopes.ts`; unlisted routes need `admin`),
 *      else 403 `{ "error": "insufficient_scope", "missingScope": "<scope>" }`.
 *      A registry credential is judged by its scopes, never by the peer
 *      (PAN-2351 D-7): a narrow token from 127.0.0.1 still gets 403.
 *  3b. The credential is of a linked machine or a connected app that the owner marked as
 *      somebody else's (PAN-7886, `foreign-peer-fence.ts`): reads pass, messages, answers and
 *      starts go to "To approve" instead of their route, and the rest gets
 *      403 `{ "code": "foreign-peer-fenced" }`.
 *   4. The request is a trusted local caller: pass. A loopback peer (the local
 *      browser, or the host-local Traefik) is local, except that with
 *      `dashboard.require_token_mint` a loopback peer carrying a proxy
 *      forwarding header is remote, and a Funnel request is never local.
 *      The `Host` header must also name this machine (PAN-5687 F-2), else
 *      403 `{ "code": "host-not-allowed" }`: a DNS-rebinding page reaches the
 *      dashboard from a loopback peer with its own domain in `Host`, and
 *      without this check it could read every GET route. Allowed: no `Host`,
 *      an IP literal, `localhost` and `*.localhost`, the Docker host names,
 *      `*.ts.net` (Tailscale Serve), this machine's hostname (and
 *      `<hostname>.local`), the host of any trusted origin, and the
 *      comma-separated `OVERDECK_ALLOWED_HOSTS` (a leading `.` matches a suffix).
 *   5. Otherwise: 401 `{ "error": "unauthorized" }`.
 *
 * Secure channels (PAN-4645 WI-4): a request whose socket is a `ChannelSocket`
 * never counts as a trusted local caller. A pairing-mode channel may reach
 * exactly `GET /api/environment`, `POST /api/machines/exchange` and (PAN-4835)
 * `POST /api/phones/exchange`, and nothing else; those two exchange routes are
 * reachable only that way, so a plain socket gets 401 there whatever it
 * presents. A link-mode channel is judged by its `machine` or `phone` credential.
 *
 * `GET /events/stream` also accepts its own `OVERDECK_EVENTS_TOKEN` bearer
 * (when that variable is set), so remote SSE consumers such as an external
 * TTS sidecar keep working (PAN-2351 D-3: existing schemes keep working). A
 * request the server knows is an isolated agent's is fenced instead (PAN-7023).
 *
 * Routes keep their own checks (Origin, CSRF, internal-token-only routes); the
 * gate only decides whether an uncredentialed request may reach them at all.
 */
import { createHash, timingSafeEqual } from 'node:crypto';

import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/http';

import { findRevokedMemberRecord, scopeSatisfies, type AccessTokenScope } from '../../lib/access-tokens.js';
import { isPublicIngressOpen, publicMcpSurface } from '../../lib/mcp/public-mcp.js';
import { type ChannelMarker, channelOfRequest } from './channel-peer.js';
import { readCappedBody } from './capped-body.js';
import { FOREIGN_PEER_FENCED, FOREIGN_PEER_FENCED_MESSAGE, foreignPeerDecision, heldRequestHandler, type HeldRequest } from './foreign-peer-fence.js';
import { jsonResponse } from './http-helpers.js';
import { phoneMayUseBrowserRoute } from './phone-browser-access.js';
import { publicIngressOf } from './public-ingress.js';
import { isolatedAgentFence, ISOLATED_FENCED_MESSAGE } from './isolated-agent-fence.js';
import { managedBotChatFence } from './managed-bot-chat-fence.js';
import { AGENT_FENCED_MESSAGE, linkActorFence } from './link-fence.js';
import { auditMemberRouteRefusal, TEAM_ROUTE_NOT_SHARED_MESSAGE, teamMemberFence } from './team-member-fence.js';
import {
  hostnameOfHostHeader,
  isAllowedLocalHost as isAllowedLocalHostFor,
  isCrossSiteBrowserRequest as isCrossSiteBrowserRequestFor,
} from '../../lib/browser-request-guard.js';
import { gatePathnameCased, requiredScopeFor } from './route-scopes.js';
import {
  credentialScopes,
  dashboardDeviceTokenFromHeaders,
  ensurePeerIdentityFresh,
  hasProxyForwardingHeader,
  isFromIsolatedPeer,
  isLoopbackPeer,
  isTrustedLocalCaller,
  resolveDashboardCredential,
} from './routes/dashboard-auth.js';
import { getHeaderFromMap, getTrustedOrigins, type HeaderMap } from './routes/origin-validation.js';

export { gatePathname } from './route-scopes.js';

/** `METHOD path` pairs that answer without a credential. */
export const REMOTE_GATE_ALLOWLIST: ReadonlySet<string> = new Set([
  'GET /api/health',
  'GET /api/environment',
  'OPTIONS /api/dashboard/session',
  'POST /api/dashboard/session',
  'POST /api/pairing/exchange',
  // HMAC-verified by its own route.
  'POST /api/webhooks/github',
]);

/** True for the paths the gate judges: `/api`, `/events` and everything under them. */
export function isGatedPath(pathname: string): boolean {
  const lower = pathname.toLowerCase();
  return lower === '/api' || lower === '/events' || lower.startsWith('/api/') || lower.startsWith('/events/');
}

function hasEventsStreamToken(headers: HeaderMap): boolean {
  const expected = process.env['OVERDECK_EVENTS_TOKEN'];
  if (!expected) return false;
  const [scheme, token] = (getHeaderFromMap(headers, 'authorization') ?? '').split(/\s+/);
  if (scheme?.toLowerCase() !== 'bearer' || !token) return false;
  const digest = (value: string) => createHash('sha256').update(value).digest();
  return timingSafeEqual(digest(token), digest(expected));
}

/**
 * `METHOD path` pairs that other sites call on purpose, so rule 1b skips them:
 * the share-probe answers the Shared Sessions page with its own CORS check,
 * and GitHub webhooks are HMAC-verified by their route.
 */
export const CROSS_SITE_ALLOWLIST: ReadonlySet<string> = new Set([
  'GET /api/share-probe',
  'OPTIONS /api/share-probe',
  'POST /api/webhooks/github',
]);

/** The card and the endpoint of a served agent, on the raw path (`lib/fleet/serve-publish.ts`). */
const SERVED_SURFACE = /^(?:GET \/a2a\/[0-9a-f]{32}\/\.well-known\/agent-card\.json|POST \/a2a\/[0-9a-f]{32})$/;
const isServedSurface = (method: string, url: string): boolean => SERVED_SURFACE.test(`${method} ${url}`);

export const CROSS_SITE_MESSAGE = 'cross-site request refused: open the dashboard from a trusted origin';

/** Rule 1b (PAN-5687 F-1): a browser on another site sent this request (`src/lib/browser-request-guard.ts`). */
export function isCrossSiteBrowserRequest(headers: HeaderMap): boolean {
  return isCrossSiteBrowserRequestFor(headers, getTrustedOrigins());
}

export const HOST_NOT_ALLOWED_MESSAGE =
  'Host not allowed: open the dashboard at localhost, or add this host as a trusted origin or to OVERDECK_ALLOWED_HOSTS';

export { hostnameOfHostHeader };

/** Rule 4's Host check (PAN-5687 F-2): `host` names this machine (`src/lib/browser-request-guard.ts`). */
export function isAllowedLocalHost(host: string | undefined, env: NodeJS.ProcessEnv = process.env): boolean {
  return isAllowedLocalHostFor(host, getTrustedOrigins(), env);
}

/** True when this server answers only secure channels and local callers (rule 0b). */
export function publicLinkOnly(env: NodeJS.ProcessEnv = process.env): boolean {
  return env['OVERDECK_PUBLIC_LINK_ONLY'] === '1';
}

export type RemoteGateRejection =
  | { status: 401 }
  | { status: 403; missingScope: AccessTokenScope }
  | { status: 403; code: 'agent-fenced' }
  | { status: 403; code: 'isolated-fenced' }
  | { status: 403; code: 'team-route-not-shared' }
  | { status: 403; code: 'cross-site' }
  | { status: 403; code: 'host-not-allowed' }
  | { status: 403; code: typeof FOREIGN_PEER_FENCED }
  | { status: 202; held: HeldRequest }
  | { status: 404 }
  | { status: 400 };

/** `METHOD path` pairs a pairing-mode channel may reach without a credential (PAN-4645, PAN-4835, PAN-4927). */
export const PAIRING_CHANNEL_ALLOWLIST: ReadonlySet<string> = new Set([
  'GET /api/environment',
  'POST /api/machines/exchange',
  'POST /api/phones/exchange',
  'POST /api/connectors/exchange',
]);
/** `METHOD path` pairs an approval-mode channel may reach without a credential (PAN-2356 D-2356-9). */
export const APPROVAL_CHANNEL_ALLOWLIST: ReadonlySet<string> = new Set(['GET /api/environment', 'POST /api/machines/approval-exchange']);
/** `METHOD path` pairs a connector-request channel may reach without a credential (PAN-5686). */
export const CONNECTOR_REQUEST_CHANNEL_ALLOWLIST: ReadonlySet<string> = new Set(['GET /api/environment', 'POST /api/connectors/access-request']);
/**
 * `METHOD path` pairs reachable only inside a pairing, approval or connector-request channel:
 * every other socket gets 401, before the cross-site and Host checks can judge it.
 */
export const CHANNEL_ONLY_SURFACES: ReadonlySet<string> = new Set([
  'POST /api/machines/exchange',
  'POST /api/machines/approval-exchange',
  'POST /api/phones/exchange',
  'POST /api/connectors/exchange',
  'POST /api/connectors/access-request',
]);

/** The gate decision for one request: `null` lets it through. */
export function remoteGateRejection(
  request: HttpServerRequest.HttpServerRequest,
  channel: ChannelMarker | null = channelOfRequest(request),
): RemoteGateRejection | null {
  const casedPath = gatePathnameCased(request.url);
  // PAN-5687: a path the gate cannot judge exactly as the router matches it is refused outright.
  if (casedPath === null) return { status: 400 };
  const pathname = casedPath.toLowerCase();
  const ingress = publicIngressOf(request);
  if (ingress === 'relay' || ingress === 'gateway') {
    // PAN-5492 FR-3: the relay serves Public MCP only, never /hooks/*, and only while all three switches hold.
    // PAN-6240: the gateway also needs the shared switch.
    const served = ingress === 'relay' && isServedSurface(request.method, request.url);
    return isPublicIngressOpen(ingress) && (served || publicMcpSurface(request.method, request.url) !== null) ? null : { status: 404 };
  }
  if (ingress === 'funnel') {
    if (request.method === 'POST' && pathname.startsWith('/hooks/')) return null;
    // PAN-4927 D-16 (PAN-4947): the public MCP surface, exact raw path, only while the operator has it on.
    return isPublicIngressOpen('funnel') && (isServedSurface(request.method, request.url) || publicMcpSurface(request.method, request.url) !== null) ? null : { status: 404 };
  }
  if (publicLinkOnly() && channel === null
    && !(isLoopbackPeer(request) && !hasProxyForwardingHeader(request.headers as HeaderMap))) {
    return { status: 404 };
  }
  if (!isGatedPath(pathname)) return null;
  const surface = `${request.method} ${pathname}`;
  if (channel?.mode === 'pairing') return PAIRING_CHANNEL_ALLOWLIST.has(surface) ? null : { status: 401 };
  if (channel?.mode === 'approval') return APPROVAL_CHANNEL_ALLOWLIST.has(surface) ? null : { status: 401 };
  if (channel?.mode === 'connector-request') return CONNECTOR_REQUEST_CHANNEL_ALLOWLIST.has(surface) ? null : { status: 401 };
  if (channel === null && !CROSS_SITE_ALLOWLIST.has(surface) && isCrossSiteBrowserRequest(request.headers as HeaderMap)) {
    return { status: 403, code: 'cross-site' };
  }
  if (CHANNEL_ONLY_SURFACES.has(surface)) return { status: 401 };
  if (REMOTE_GATE_ALLOWLIST.has(surface)) return null;
  const headers = request.headers as HeaderMap;
  const credential = resolveDashboardCredential(headers, channel);
  if (credential !== null) {
    // PAN-4650 D-4650-7, PAN-6231: an agent on a linked machine reads here and writes only through the fence's open doors.
    if (linkActorFence(credential, request.method, casedPath)) return { status: 403, code: 'agent-fenced' };
    // PAN-5754: an isolated agent's token never drives an unisolated session.
    if (isolatedAgentFence(credential, request.method, casedPath)) return { status: 403, code: 'isolated-fenced' };
    // PAN-630 D-5: a member credential reaches only the member routes, judged by authorizeWorkspace in the route.
    // It carries no scopes, so it never reaches the scope check below.
    if (credential.kind === 'member') return teamMemberFence(credential, request.method, casedPath) ? { status: 403, code: 'team-route-not-shared' } : null;
    // PAN-8188: nobody but the operator opens the conversation behind a chat with a managed bot.
    if (managedBotChatFence(credential, request.url)) return { status: 404 };
    // PAN-2351 D-7: a registry credential is judged by its scopes, never by the peer.
    const required = requiredScopeFor(request.method, pathname);
    // PAN-6051 D-1: a paired phone also reaches the browser viewer routes, by kind and an explicit list.
    if (scopeSatisfies(credentialScopes(credential), required) || phoneMayUseBrowserRoute(credential, request.method, pathname)) {
      const foreign = foreignPeerDecision(credential, request.method, casedPath, required);
      if (foreign === null) return null;
      return foreign === 'refuse' ? { status: 403, code: FOREIGN_PEER_FENCED } : { status: 202, held: foreign };
    }
    return { status: 403, missingScope: required };
  }
  // A channel request is never a trusted local caller (D-4645-10).
  if (channel !== null) return { status: 401 };
  if (pathname === '/events/stream' && hasEventsStreamToken(headers)) {
    // PAN-7023: the stream is fenced for an isolated agent whatever bearer it presents.
    return isFromIsolatedPeer(request) ? { status: 403, code: 'isolated-fenced' } : null;
  }
  if (isTrustedLocalCaller(request)) {
    return isAllowedLocalHost(getHeaderFromMap(headers, 'host')) ? null : { status: 403, code: 'host-not-allowed' };
  }
  return { status: 401 };
}

/** The longest body of a held request: words and options, never a file. */
const HELD_BODY_MAX_BYTES = 256 * 1024;

/** Answers a held request without its route: the door of "To approve" keeps it and says what the sender reads. */
const answerHeld = (held: HeldRequest, request: HttpServerRequest.HttpServerRequest) =>
  Effect.gen(function* () {
    const handle = heldRequestHandler();
    if (handle === null) return jsonResponse({ error: 'This dashboard cannot ask its owner.', code: 'gate-not-here' }, { status: 503 });
    const raw = yield* readCappedBody(request, HELD_BODY_MAX_BYTES);
    if (raw === 'too-large') return jsonResponse({ error: 'This request is too long to wait for the owner.' }, { status: 413 });
    const body = raw === 'unreadable' ? null : jsonObjectOf(raw.toString('utf8'));
    if (body === null) return jsonResponse({ error: 'The body must be a JSON object.' }, { status: 400 });
    const answer = yield* Effect.promise(() => handle(held, body));
    return jsonResponse(answer.body, { status: answer.status });
  });

function jsonObjectOf(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

export const remoteRequestGateLayer = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      // PAN-5697: the peer-trust checks below and in every route behind this
      // gate read a cached managed-Traefik identity; refresh it first.
      yield* Effect.promise(() => ensurePeerIdentityFresh(request));
      const rejection = remoteGateRejection(request);
      if (rejection?.status === 202) return yield* answerHeld(rejection.held, request);
      if (rejection?.status === 403 && 'code' in rejection) {
        const error = rejection.code === 'cross-site' ? CROSS_SITE_MESSAGE
          : rejection.code === 'host-not-allowed' ? HOST_NOT_ALLOWED_MESSAGE
          : rejection.code === 'isolated-fenced' ? ISOLATED_FENCED_MESSAGE
          : rejection.code === 'team-route-not-shared' ? TEAM_ROUTE_NOT_SHARED_MESSAGE
          : rejection.code === FOREIGN_PEER_FENCED ? FOREIGN_PEER_FENCED_MESSAGE
          : AGENT_FENCED_MESSAGE;
        if (rejection.code === 'team-route-not-shared') {
          // PAN-630 D-26: the one denied audit line for this refusal.
          const member = resolveDashboardCredential(request.headers as HeaderMap, channelOfRequest(request));
          if (member?.kind === 'member') auditMemberRouteRefusal(member, request.method, gatePathnameCased(request.url) ?? '');
        }
        return jsonResponse({ error, code: rejection.code }, { status: 403 });
      }
      if (rejection?.status === 403) {
        return jsonResponse({ error: 'insufficient_scope', missingScope: rejection.missingScope }, { status: 403 });
      }
      if (rejection?.status === 404) return jsonResponse({ error: 'not found' }, { status: 404 });
      if (rejection?.status === 400) return jsonResponse({ error: 'bad request path' }, { status: 400 });
      if (rejection) {
        // PAN-630 D-12: a revoked teammate's request is refused like any unknown token, and audited.
        const revoked = findRevokedMemberRecord(dashboardDeviceTokenFromHeaders(request.headers as HeaderMap));
        if (revoked?.memberUserId && revoked.memberLogin) {
          auditMemberRouteRefusal({ tokenId: revoked.id, userId: revoked.memberUserId, login: revoked.memberLogin }, request.method, gatePathnameCased(request.url) ?? '', { status: 401, reason: 'revoked' });
        }
        return jsonResponse({ error: 'unauthorized' }, { status: 401 });
      }
      return yield* httpEffect;
    }),
  { global: true },
);
