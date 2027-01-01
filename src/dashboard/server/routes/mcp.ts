/**
 * `/mcp` (PAN-4649 FR-8) — the Overdeck MCP server over streamable HTTP, in
 * stateless JSON mode: every `POST /mcp` gets a fresh MCP server and
 * transport, answers with one JSON body, and keeps no session (D-4649-2).
 * `GET` and `DELETE` answer 405 with `Allow: POST`.
 *
 * `/mcp` is outside `/api/` and `/events/`, so the remote request gate does
 * not see it; this handler checks the credential itself (D-4649-4), in order:
 * an untrusted present Origin → 403, no internal token configured → 503, no
 * credential → 401, a credential that is not `kind: 'token'` (the internal
 * token, the root session, a paired device) → 403, a token with `admin` → 403.
 * MCP is always fenced (D-21): it never runs with a root credential. The 401
 * carries `WWW-Authenticate` naming the OAuth protected-resource metadata when
 * the request's host is a trusted origin (PAN-4945), or the configured relay
 * hostname for a relay request. Over a public ingress, Tailscale Funnel
 * (PAN-4947) or the overdeck.ai relay (PAN-5492), a token without
 * `oauthClientId` gets 403.
 *
 * Each tool proxies a dashboard route over the loopback URL with the caller's
 * own Bearer token, so the route-scope table judges every tool call and a
 * revoked token fails its next request. The token travels only in the
 * `Authorization` header (NFR-4).
 *
 * An authenticated request is labelled `dashboard_http`, or `public_http` over
 * either public ingress, and noted for MCP usage telemetry before the SDK transport runs, so a
 * protocol revision the transport refuses is still recorded (PAN-5083).
 *
 * When the transport refuses a request (a 4xx answer), the route writes one activity entry,
 * `MCP POST /mcp <status> refused: <reason>`, whose details give the reason code, the request's
 * shape (`mcp-refusal.ts`), the ingress and the OAuth client id (PAN-6236 FR-8). The details also
 * say whether `Mcp-Session-Id` and `Accept` were sent (`hasSessionId`, `hasAccept`) and give the
 * JSON-RPC error code of the answer (`rpcErrorCode`) (PAN-6291 FR-1). A newer-revision client's
 * `server/discover` version probe is expected: its entry is `info`, reads
 * `MCP POST /mcp 400 expected version probe: server/discover <version>` and carries
 * `expected: 'version-probe'` (PAN-6291 FR-3). The route also leaves a refusal note for the public
 * MCP funnel entry (`mcp-refusal-note.ts`). No entry carries the SDK's message, a header value or a
 * value from the body (NFR-1).
 */
import { randomUUID } from 'node:crypto';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { emitActivityEntry, type EmitActivityOptions } from '../../../lib/activity-logger.js';
import { getDashboardLoopbackApiUrl } from '../../../lib/config.js';
import { getInternalToken } from '../../../lib/internal-token.js';
import { createFetchDashboardApi, type DashboardApi } from '../../../lib/mcp/dashboard-api.js';
import { isVersionProbe, mcpHeaderPresence, mcpRequestShape, refusalReason, rpcErrorCodeOf } from '../../../lib/mcp/mcp-refusal.js';
import { gatewayBindingRefused } from '../../../lib/mcp/public-mcp.js';
import { createOverdeckMcpServer, hasAgentId, type McpToolContext } from '../../../lib/mcp/server.js';
import { mcpUsageTelemetry, type McpUsageLabel, type McpUsageTelemetry } from '../../../lib/telemetry/mcp.js';
import { mcpAuthForToken } from '../../../lib/telemetry/mcp-classify.js';
import { jsonResponse } from '../http-helpers.js';
import { isolatedCallerOf, managedBotCallerOf } from '../isolated-agent-fence.js';
import { noteMcpRefusal, type McpRefusalNote } from '../mcp-refusal-note.js';
import { publicIngressOf } from '../public-ingress.js';
import { httpHandler } from './http-handler.js';
import { credentialScopes, dashboardDeviceTokenFromHeaders, type DashboardCredential, resolveDashboardCredential } from './dashboard-auth.js';
import { issuerFor } from './mcp-oauth.js';
import { getHeaderFromMap, validateOriginHeaders, type HeaderMap } from './origin-validation.js';

export interface McpRouteDeps {
  makeApi(token: string): DashboardApi;
  /** PAN-5083: MCP usage telemetry; defaults to the process tracker. */
  usage?: McpUsageTelemetry;
  /** PAN-6236 FR-8: where the refusal entry goes; defaults to the activity feed. */
  audit?: (entry: EmitActivityOptions) => void;
}

/** Who sent the request, for the refusal entry. */
interface McpRequestOrigin {
  ingress: string;
  clientId: string | null;
}

const NO_STORE = { 'Cache-Control': 'no-store' };
const FENCED_ERROR = 'MCP needs an access token without admin scope; use Copy MCP URL in Settings → Anywhere';
const PUBLIC_OAUTH_ONLY = 'public MCP accepts only OAuth sign-ins';

function headersOf(request: HttpServerRequest.HttpServerRequest): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers as HeaderMap)) {
    if (typeof value === 'string') headers.set(name, value);
    else if (Array.isArray(value)) headers.set(name, value.join(', '));
  }
  return headers;
}

/** What decides which tools a token sees. `POST /api/self/mcp-tools` asks it too, so both answer the same list. */
export function mcpCallerOf(credential: Extract<DashboardCredential, { kind: 'token' }>): Omit<McpToolContext, 'api'> {
  return {
    scopes: credential.scopes,
    isAgent: hasAgentId(credential),
    isolated: isolatedCallerOf(credential) !== null,
    isBot: Boolean(credential.oauthClientId),
    isManagedBot: managedBotCallerOf(credential) !== null,
  };
}

/** Serve one stateless MCP request: a fresh server and transport, closed after the response body is read. */
async function serveMcpRequest(
  deps: McpRouteDeps,
  token: string,
  caller: Omit<McpToolContext, 'api'>,
  headers: Headers,
  body: string,
  label: McpUsageLabel,
  origin: McpRequestOrigin,
  onRefusal: (note: McpRefusalNote) => void,
) {
  const usage = deps.usage ?? mcpUsageTelemetry;
  const audit = deps.audit ?? emitActivityEntry;
  try {
    usage.noteRequest(label, JSON.parse(body), headers.get('mcp-protocol-version') ?? undefined);
  } catch {
    // An unparsable body is the transport's to refuse; telemetry skips it.
  }
  const transport = new WebStandardStreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
  const server = createOverdeckMcpServer({ api: deps.makeApi(token), ...caller }, undefined, { label, telemetry: usage });
  // Set before connect, so the server's own handler wraps it rather than replacing it.
  let sdkError: string | undefined;
  transport.onerror = (error) => {
    sdkError ??= error.message;
  };
  try {
    await server.connect(transport);
    const webResponse = await transport.handleRequest(new Request('http://localhost/mcp', { method: 'POST', headers, body }));
    const text = await webResponse.text();
    if (webResponse.status >= 400 && webResponse.status < 500) {
      const reason = refusalReason(sdkError);
      const shape = mcpRequestShape(body, headers.get('mcp-protocol-version'));
      const probe = isVersionProbe(webResponse.status, reason, shape);
      const details = { reason, ...(probe ? { expected: 'version-probe' } : {}), ...shape, ...mcpHeaderPresence(headers), rpcErrorCode: rpcErrorCodeOf(text), ...origin };
      audit({
        ...(probe ? {} : { id: `mcp-refusal:${webResponse.status}:${randomUUID()}` }),
        source: 'dashboard',
        level: probe ? 'info' : 'warn',
        audience: probe ? 'diagnostic' : 'feed',
        message: probe
          ? `MCP POST /mcp 400 expected version probe: server/discover ${shape.protocolVersion}`
          : `MCP POST /mcp ${webResponse.status} refused: ${reason}`,
        details: JSON.stringify(details),
      });
      onRefusal({ reason, expectedProbe: probe });
    }
    const responseHeaders: Record<string, string> = { ...NO_STORE };
    webResponse.headers.forEach((value, name) => {
      if (name !== 'content-type' && name !== 'content-length') responseHeaders[name] = value;
    });
    return HttpServerResponse.text(text, {
      status: webResponse.status,
      contentType: webResponse.headers.get('content-type') ?? 'application/json',
      headers: responseHeaders,
    });
  } finally {
    await server.close();
  }
}

export function makeMcpRouteLayer(deps: McpRouteDeps) {
  const postMcpRoute = HttpRouter.add(
    'POST',
    '/mcp',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const headers = request.headers as HeaderMap;
      // Only a present Origin is judged: MCP clients send none, and the
      // credential checks below refuse an unauthenticated request with 401.
      if (getHeaderFromMap(headers, 'origin') !== undefined && !validateOriginHeaders(headers, request.method).ok) {
        return jsonResponse({ error: 'Invalid origin' }, { status: 403, headers: NO_STORE });
      }
      if (!getInternalToken()) {
        return jsonResponse({ error: 'dashboard session token not configured' }, { status: 503, headers: NO_STORE });
      }
      const credential = resolveDashboardCredential(headers);
      if (!credential) {
        // PAN-4945 (RFC 9728 §5.1): point an OAuth client at the protected-resource metadata.
        const issuer = issuerFor(request);
        const challenge: Record<string, string> = issuer ? { 'WWW-Authenticate': `Bearer resource_metadata="${issuer}/.well-known/oauth-protected-resource/mcp"` } : {};
        return jsonResponse({ error: 'unauthorized' }, { status: 401, headers: { ...NO_STORE, ...challenge } });
      }
      // PAN-6240 D-8: a gateway sign-in's token only on gateway ingress, and only such a token there.
      const ingress = publicIngressOf(request);
      if (gatewayBindingRefused(ingress, credential.kind === 'token' ? credential.publicIngress : undefined)) {
        return jsonResponse({ error: 'invalid_token' }, { status: 401, headers: { ...NO_STORE, 'WWW-Authenticate': 'Bearer error="invalid_token"' } });
      }
      const token = dashboardDeviceTokenFromHeaders(headers);
      if (credential.kind !== 'token' || !token || credentialScopes(credential).includes('admin')) {
        return jsonResponse({ error: FENCED_ERROR }, { status: 403, headers: NO_STORE });
      }
      // PAN-4947 FR-3, PAN-5492 FR-6: over a public ingress (Funnel or the relay) only an OAuth sign-in may use MCP.
      if (ingress !== null && !credential.oauthClientId) {
        return jsonResponse({ error: PUBLIC_OAUTH_ONLY }, { status: 403, headers: NO_STORE });
      }
      const label: McpUsageLabel = {
        surface: ingress !== null ? 'public_http' : 'dashboard_http',
        auth: mcpAuthForToken(credential),
        callerKey: credential.oauthClientId ?? credential.tokenId,
      };
      const body = yield* request.text;
      const origin: McpRequestOrigin = { ingress: ingress ?? 'local', clientId: credential.oauthClientId ?? null };
      return yield* Effect.promise(() => serveMcpRequest(deps, token, mcpCallerOf(credential), headersOf(request), body, label, origin, (note) => noteMcpRefusal(request, note)));
    })),
  );

  const methodNotAllowed = Effect.succeed(
    jsonResponse({ error: 'method_not_allowed' }, { status: 405, headers: { ...NO_STORE, Allow: 'POST' } }),
  );
  const getMcpRoute = HttpRouter.add('GET', '/mcp', methodNotAllowed);
  const deleteMcpRoute = HttpRouter.add('DELETE', '/mcp', methodNotAllowed);

  return Layer.mergeAll(postMcpRoute, getMcpRoute, deleteMcpRoute);
}

export const mcpRouteLayer = makeMcpRouteLayer({
  makeApi: (token) => createFetchDashboardApi({ baseUrl: getDashboardLoopbackApiUrl(), token }),
});
