/**
 * The declared auth policy of every dashboard HTTP route (PAN-5687).
 *
 * Every route under `/api/` or `/events/` is guarded by the remote request
 * gate (`remote-request-gate.ts`): a credential judged by the route-scope
 * table, or an uncredentialed local caller whose `Origin` and `Host` name this
 * machine. Its unauthenticated exceptions are declared, with reasons, in
 * `REMOTE_GATE_ALLOWLIST` and `CROSS_SITE_ALLOWLIST` there.
 *
 * A route outside those prefixes never passes through the gate, so it must be
 * declared here with the guard its handler applies, or as public with a
 * reason. `__tests__/route-auth-policy.test.ts` enumerates every route
 * `makeRoutesLayer` registers and fails on an undeclared one, on a stale
 * entry, and on any gated route the gate does not refuse to a cross-site page,
 * a DNS-rebinding page or a LAN peer.
 */

export interface UngatedRoutePolicy {
  /** `METHOD path` exactly as the route registers it. */
  surface: string;
  /** `route`: the handler checks the caller itself. `public`: reachable by anyone on purpose. */
  guard: 'route' | 'public';
  reason: string;
  /** Registered while its layer is built rather than at import, so the guard test cannot see it and skips its stale check. */
  registeredAtLayerBuild?: true;
}

export const UNGATED_ROUTE_POLICIES: ReadonlyArray<UngatedRoutePolicy> = [
  { surface: 'GET *', guard: 'public', reason: 'static SPA shell and assets; remote plain-HTTP browsers get "Use HTTPS" (plain-http-guard.ts)' },
  { surface: 'GET /ws/rpc', guard: 'route', reason: 'authorizeRpcUpgrade: trusted Origin, then a credential with a read scope', registeredAtLayerBuild: true },
  { surface: 'GET /oauth/account/callback', guard: 'route', reason: 'account sign-in redirect_uri: answers only a direct loopback peer with no forwarding headers, then consumes its PKCE sign-in slot' },
  { surface: 'GET /knowledge-viewer/*', guard: 'route', reason: 'rejectUnauthorizedDashboardRequest, then the per-project viewer access token' },
  { surface: 'GET /a/:slug', guard: 'public', reason: 'shared artifact link served by slug; an unshared artifact answers 410' },
  { surface: 'POST /mcp', guard: 'route', reason: 'an untrusted Origin is refused, then an odk_ bearer token whose scopes the MCP tools enforce' },
  { surface: 'GET /mcp', guard: 'public', reason: 'answers 405 method_not_allowed and nothing else' },
  { surface: 'DELETE /mcp', guard: 'public', reason: 'answers 405 method_not_allowed and nothing else' },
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
