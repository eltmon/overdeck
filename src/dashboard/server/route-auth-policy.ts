/**
 * The declared auth policy of every dashboard HTTP route and raw Node
 * listener (PAN-5687).
 *
 * Every route under `/api/` or `/events/` is guarded by the remote request
 * gate (`remote-request-gate.ts`), a global middleware in `makeRoutesLayer`:
 * a credential judged by the route-scope table, or an uncredentialed local
 * caller whose `Origin` and `Host` name this machine. Its unauthenticated
 * exceptions are declared, with reasons, in `REMOTE_GATE_ALLOWLIST` and
 * `CROSS_SITE_ALLOWLIST` there.
 *
 * A route outside those prefixes never passes through the gate, so it is
 * declared in `UNGATED_ROUTE_POLICIES` with the guard its handler applies, or
 * as public with a reason. The raw Node listeners `installRawNodeHandlers`
 * (`server.ts`) installs see requests before the router at all, so each is
 * declared in `RAW_NODE_HANDLERS` with the listeners it adds.
 *
 * `__tests__/route-auth-policy.test.ts` serves `makeRoutesLayer` itself and
 * fails on an undeclared or stale route, on any gated route the gate does not
 * refuse to a cross-site page, a DNS-rebinding page or a LAN peer, on the gate
 * missing from the served layer, and on a raw listener the declarations do
 * not account for.
 */

export interface UngatedRoutePolicy {
  /** `METHOD path` exactly as the route registers it. */
  surface: string;
  /** `route`: the handler checks the caller itself. `public`: reachable by anyone on purpose. */
  guard: 'route' | 'public';
  reason: string;
}

export const UNGATED_ROUTE_POLICIES: ReadonlyArray<UngatedRoutePolicy> = [
  { surface: 'GET *', guard: 'public', reason: 'static SPA shell and assets; remote plain-HTTP browsers get "Use HTTPS" (plain-http-guard.ts)' },
  { surface: 'GET /ws/rpc', guard: 'route', reason: 'authorizeRpcUpgrade: trusted Origin, then a credential with a read scope' },
  { surface: 'GET /ws/browser', guard: 'route', reason: 'authorizeBrowserViewerUpgrade: trusted Origin, then admin, or a paired phone with operate (PAN-6051)' },
  { surface: 'GET /ws/browser-devtools', guard: 'route', reason: 'authorizeDashboardUpgrade: trusted Origin, then a credential with the admin scope (PAN-6049)' },
  { surface: 'GET /ws/browser-extension', guard: 'route', reason: 'authorizeDashboardUpgrade: trusted Origin, then a credential with the admin scope; input only from the viewer that opened the surface while it controls the tab (PAN-6048)' },
  {
    surface: 'GET /oauth/account/callback',
    guard: 'route',
    reason: 'account sign-in redirect_uri: answers only an isLoopbackPeer caller (loopback, or the managed Traefik forwarding a local browser) with no forwarding headers and no Funnel marker, then consumes its PKCE sign-in slot',
  },
  {
    surface: 'GET /oauth/github-app/start',
    guard: 'route',
    reason: 'GitHub App setup form (PAN-6896): answers only a direct isLoopbackPeer caller with no forwarding headers and no public ingress, and only for the live one-time state value',
  },
  {
    surface: 'GET /oauth/github-app/callback',
    guard: 'route',
    reason: 'GitHub App manifest redirect_url (PAN-6896): the same caller check, then consumes the pending setup slot for the matching state value',
  },
  { surface: 'GET /knowledge-viewer/*', guard: 'route', reason: 'rejectUnauthorizedDashboardRequest, then the per-project viewer access token' },
  {
    surface: 'GET /a/:slug',
    guard: 'public',
    reason: 'raw artifact page: answers only on the artifact raw-origin host (isArtifactHost) for a valid 8-character slug, serves only the published snapshot under a restrictive CSP, and an unshared artifact answers 410',
  },
  {
    surface: 'GET /a2a/:id/.well-known/agent-card.json',
    guard: 'route',
    reason: 'A2A card of a published agent (PAN-8206): answers only a request that came in as far as the operator published it (reachesServed), with the fields typed for it; everything else is one 404',
  },
  {
    surface: 'POST /a2a/:id',
    guard: 'route',
    reason: 'A2A request to a published agent (PAN-8206): the same reach check, then the credential of one caller of that agent (receiveServe), checked again before the answer; no dashboard credential counts here',
  },
  { surface: 'POST /mcp', guard: 'route', reason: 'an untrusted Origin is refused, then an odk_ bearer token whose scopes the MCP tools enforce' },
  { surface: 'GET /mcp', guard: 'public', reason: 'answers 405 method_not_allowed and nothing else' },
  { surface: 'DELETE /mcp', guard: 'public', reason: 'answers 405 method_not_allowed and nothing else' },
  {
    surface: 'GET /mcp/bot-file',
    guard: 'public',
    reason: 'bot task file link (PAN-6363): the unguessable token in the query is the credential; only a claimed, unexpired task\'s current token serves, and every refusal is 404 (bot-task-file.ts)',
  },
  { surface: 'POST /hooks/:id/:secret', guard: 'public', reason: 'trigger delivery; the unguessable secret in the path is the credential (trigger-hooks.ts)' },
  { surface: 'POST /oauth/mcp/register', guard: 'public', reason: 'OAuth dynamic client registration for MCP clients (RFC 7591)' },
  { surface: 'GET /oauth/mcp/authorize', guard: 'public', reason: 'OAuth authorize step; the operator approves each sign-in in the dashboard' },
  { surface: 'GET /oauth/mcp/authorize/status', guard: 'public', reason: 'polls one pending OAuth authorization by its unguessable id' },
  { surface: 'POST /oauth/mcp/token', guard: 'public', reason: 'OAuth token endpoint; needs a code and PKCE verifier from an approved sign-in' },
  { surface: 'POST /oauth/mcp/revoke', guard: 'public', reason: 'OAuth token revocation (RFC 7009); revoking needs the token itself' },
  { surface: 'GET /.well-known/oauth-protected-resource', guard: 'public', reason: 'OAuth protected-resource metadata (RFC 9728)' },
  { surface: 'GET /.well-known/oauth-protected-resource/mcp', guard: 'public', reason: 'OAuth protected-resource metadata for /mcp (RFC 9728)' },
  { surface: 'GET /.well-known/oauth-authorization-server', guard: 'public', reason: 'OAuth authorization-server metadata (RFC 8414)' },
];

export interface RawNodeHandlerPolicy {
  /** The setup function `installRawNodeHandlers` calls. */
  name: string;
  /** True when it registers a route with the upgrade dispatcher under `name`, in this order. */
  upgradeRoute?: true;
  /** Listeners it adds directly to the server, by event. */
  listeners: Readonly<Record<string, number>>;
  /** True when it replaces `server.on` to intercept the listeners registered after it. */
  wrapsOn: boolean;
  guard: string;
}

export const RAW_NODE_HANDLERS: ReadonlyArray<RawNodeHandlerPolicy> = [
  { name: 'guardConnections', listeners: {}, wrapsOn: false, guard: 'admits nothing: it wraps server.emit so that every connection keeps an error listener and an upgrade handler that throws closes only its own connection (PAN-7249)' },
  { name: 'upgrade dispatcher', listeners: { upgrade: 1 }, wrapsOn: true, guard: 'admits nothing: it gives each upgrade to the first upgradeRoute below that takes it, else to Effect (upgrade-dispatcher.ts, PAN-7249)' },
  { name: 'setupRelayIngressGuard', upgradeRoute: true, listeners: {}, wrapsOn: false, guard: 'refuses every WebSocket upgrade on an MCP relay socket with 403; it is the first upgrade route, so nothing else sees a relay socket (PAN-5492)' },
  { name: 'setupWorkspaceWakeHost', upgradeRoute: true, listeners: {}, wrapsOn: true, guard: 'answers only wake-router requests (Traefik marker header) from a trusted local caller (isTrustedLocalNodeRequest); mutations go through rejectUnsafeDashboardMutationRequest' },
  { name: 'setupTerminalWebSocket', upgradeRoute: true, listeners: {}, wrapsOn: false, guard: '/ws/terminal: authorizeDashboardUpgrade (trusted Origin, credential, operate scope)' },
  { name: 'setupLinkedWebSocket', upgradeRoute: true, listeners: {}, wrapsOn: false, guard: '/ws/linked/<environmentId>/{rpc,terminal}: authorizeDashboardUpgrade, admin scope for a browser; /rpc over a channel admits only a paired phone with read:conversations and forwards its ceiling (PAN-4887); every other channel caller, and /terminal over any channel, gets no-chained-hops' },
  { name: 'setupForwardWebSocket', upgradeRoute: true, listeners: {}, wrapsOn: false, guard: '/ws/forward: authorizeDashboardUpgrade with the forward scope, secure channel only' },
  { name: 'setupBrowserTunnelWebSocket', upgradeRoute: true, listeners: {}, wrapsOn: false, guard: '/ws/browser-tunnel: authorizeDashboardUpgrade with the forward scope, secure channel only, agent actors fenced; destinations pass the tunnel destination policy (PAN-6047)' },
  { name: 'setupBrowserDeviceTunnelWebSocket', upgradeRoute: true, listeners: {}, wrapsOn: false, guard: '/ws/browser-device-tunnel: authorizeDashboardUpgrade with the operate scope, secure channel only, phone credentials only, browser.network.phone_tunnel on; destinations are this machine\'s loopback only (PAN-6051)' },
  { name: 'setupBrowserDesktopTunnelWebSocket', upgradeRoute: true, listeners: {}, wrapsOn: false, guard: '/ws/browser-desktop-tunnel: authorizeDashboardUpgrade with the forward scope, plain sockets only, person credentials only, gated by decidePreviewTunnel; loopback destinations only (PAN-6050)' },
  { name: 'setupBrowserBridgeWebSocket', upgradeRoute: true, listeners: {}, wrapsOn: false, guard: '/ws/browser-bridge: authorizeDashboardUpgrade with the forward scope, secure channel only, machine credentials only, agent actors fenced (PAN-6047)' },
  { name: 'setupKnowledgeViewerProxy', upgradeRoute: true, listeners: {}, wrapsOn: true, guard: "knowledge viewer HTTP and WebSocket proxy: the per-project viewer access token, then (HTTP with the cookie) only the viewer's own pages, (WebSocket) an Origin check" },
  { name: 'setupVoiceWebSocket', upgradeRoute: true, listeners: {}, wrapsOn: false, guard: '/ws/voice: authorizeDashboardUpgrade, admin scope' },
  { name: 'setupAutoPresoWebSocket', upgradeRoute: true, listeners: {}, wrapsOn: false, guard: '/ws/autopreso: authorizeDashboardUpgrade, admin scope' },
  {
    name: 'installChannelListener',
    upgradeRoute: true,
    listeners: { close: 1 },
    wrapsOn: false,
    guard: 'secure channels: Noise handshake against a pinned machine, phone or connector key, or a live pairing or approval credential; /ws/link the same; channel requests then face the gate as channel credentials only',
  },
];
