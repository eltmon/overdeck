/**
 * PAN-4947 (PAN-4927 W-FUN1): rate limit and audit every public MCP request
 * that arrives through a public ingress: Tailscale Funnel, or the overdeck.ai
 * relay (PAN-5492, `publicIngressOf`).
 *
 * D-5: one global middleware covers all ten surfaces. It acts only on the
 * requests the gate admits through rule 0 for public MCP (a public ingress
 * that `isPublicIngressOpen` admits, an exact public surface), so it is correct
 * in either order against `remoteRequestGateLayer`. Every other request passes
 * untouched.
 * D-6: keys are `token:<tokenId>` (60/min) for a `POST /mcp` with an OAuth
 * token, `poll:<ip>` (60/min) for the authorize page's status poll,
 * `file:<ip>` (60/min) for a bot task file download (PAN-6363 D-18: a large
 * fetch may retry or use ranges), and `ip:<ip>` (20/min) for everything else.
 * The audit records the file surface without its query, so never the token. The IP is `publicClientIp`: the
 * relay socket tag's client IP for a relay request (never `x-forwarded-for`,
 * which a relay visitor controls), the first `x-forwarded-for` entry for a
 * Funnel request, else `unknown`.
 * D-7: fixed windows from a key's first request (`public-mcp-rate-limit.ts`).
 * D-8 (PAN-6731): every request is counted in `public-mcp-usage.ts`, keyed by
 * the credential-derived OAuth client id only (never the authorize page's
 * `client_id` query, which a visitor controls) — never the request body, a
 * token, a code or a header value. An Activity entry is written only for a
 * non-routine request (status 500, or the route refuses it) or a 429; a
 * routine request, including an expected version probe (the route already
 * writes its own row for that), writes none. A `POST /mcp` entry also
 * carries `authScheme` (`authSchemeOf`), the shape of the authorization
 * header without its value (PAN-5058). Every entry's details carry `ingress`
 * (`funnel`, `relay` or `gateway`; PAN-5492 D-15, PAN-6240), and a `client_id`
 * query value that is not a minted client id is logged as null. A `POST /mcp`
 * entry the transport refused also carries `reason` (and
 * `expected: 'version-probe'`, unreachable here since a probe writes no
 * entry), read from the route's refusal note (`mcp-refusal-note.ts`); its
 * message reads `Public MCP POST /mcp 400 (version probe)` (kept in one spot
 * for the message format even though `finish` never reaches it) or
 * `Public MCP POST /mcp <status> (refused: <reason>)`. The body is still
 * never read (PAN-6291).
 */
import { randomUUID } from 'node:crypto';
import { Effect, Exit } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { emitActivityEntry, type EmitActivityOptions } from '../../lib/activity-logger.js';
import { CLIENT_ID_PREFIX } from '../../lib/mcp/oauth-flow.js';
import { isPublicIngressOpen, publicMcpSurface } from '../../lib/mcp/public-mcp.js';
import { jsonResponse } from './http-helpers.js';
import { mcpRefusalNoteOf, type McpRefusalNote } from './mcp-refusal-note.js';
import { publicClientIp, publicIngressOf } from './public-ingress.js';
import { createFixedWindowLimiter, type FixedWindowLimiter } from './public-mcp-rate-limit.js';
import { publicMcpUsage, type PublicMcpUsageRecorder } from './public-mcp-usage.js';
import { resolveDashboardCredential } from './routes/dashboard-auth.js';
import { getHeaderFromMap, type HeaderMap } from './routes/origin-validation.js';

const MCP_LIMIT = 60;
const POLL_LIMIT = 60;
const FILE_LIMIT = 60;
const IP_LIMIT = 20;
/** The shape `registerClient` mints; any other `client_id` from the public authorize URL is audited as null. */
const CLIENT_ID_SHAPE = new RegExp(`^${CLIENT_ID_PREFIX}[0-9a-f]{32}$`);

export interface PublicMcpFunnelDeps {
  limiter: FixedWindowLimiter;
  audit: (entry: EmitActivityOptions) => void;
  usage?: PublicMcpUsageRecorder;
}

/**
 * The scheme of the `authorization` header, never its value (PAN-5058 W-1b):
 * `bearer` for `Bearer <value>`, `bare` for a lone token, `none` when absent
 * or empty, and `other` for any other shape. A 401 alone cannot tell a bare
 * token from a missing or expired one, so the audit records this instead.
 */
export function authSchemeOf(headers: HeaderMap): 'none' | 'bearer' | 'bare' | 'other' {
  const value = getHeaderFromMap(headers, 'authorization')?.trim();
  if (!value) return 'none';
  const parts = value.split(/\s+/);
  if (parts.length >= 2 && parts[0]!.toLowerCase() === 'bearer') return 'bearer';
  return parts.length === 1 ? 'bare' : 'other';
}

export function makePublicMcpFunnelLayer(deps: PublicMcpFunnelDeps) {
  return HttpRouter.middleware(
    (httpEffect) =>
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const headers = request.headers as HeaderMap;
        const ingress = publicIngressOf(request);
        if (ingress === null || !isPublicIngressOpen(ingress)) return yield* httpEffect;
        const surface = publicMcpSurface(request.method, request.url);
        if (surface === null) return yield* httpEffect;

        const ip = publicClientIp(request);
        const credential = surface === 'POST /mcp' ? resolveDashboardCredential(headers) : null;
        const oauthClientId = credential?.kind === 'token' ? credential.oauthClientId : undefined;
        const [key, limit] = credential?.kind === 'token' && oauthClientId
          ? [`token:${credential.tokenId}`, MCP_LIMIT]
          : surface === 'GET /oauth/mcp/authorize/status'
            ? [`poll:${ip}`, POLL_LIMIT]
            : surface === 'GET /mcp/bot-file'
              ? [`file:${ip}`, FILE_LIMIT]
              : [`ip:${ip}`, IP_LIMIT];
        const queryClientId = surface === 'GET /oauth/mcp/authorize'
          ? new URL(request.url, 'http://localhost').searchParams.get('client_id')
          : null;
        const clientId = oauthClientId
          ?? (queryClientId !== null && CLIENT_ID_SHAPE.test(queryClientId) ? queryClientId : null);
        const authScheme = surface === 'POST /mcp' ? authSchemeOf(headers) : undefined;
        const audit = (status: number, note: McpRefusalNote | null = null) => deps.audit({
          id: `mcp-refusal:${status}:${randomUUID()}`, // one feed row per status; Diagnostics keeps each
          source: 'dashboard',
          level: status === 429 ? 'warn' : 'info',
          // PAN-6732: a refusal or an error is news. A 401 is not: every sign-in starts with one,
          // and so does every refresh of an expired token.
          audience: status === 401 ? 'diagnostic' : 'feed',
          message: `Public MCP ${surface} ${status}${note === null ? '' : note.expectedProbe ? ' (version probe)' : ` (refused: ${note.reason})`}`,
          details: JSON.stringify({
            clientId,
            authScheme,
            ingress,
            ...(note === null ? {} : { reason: note.reason, ...(note.expectedProbe ? { expected: 'version-probe' } : {}) }),
          }),
        });

        // PAN-6731 D-1, D-8: count every request; only a non-routine one becomes an Activity row.
        // An expected version probe is routine here: the /mcp route already writes its own row.
        const finish = (status: number, note: McpRefusalNote | null = null) => {
          deps.usage?.record({ clientId: oauthClientId ?? null, status, ingress });
          if (status >= 400 && note?.expectedProbe !== true) audit(status, note);
        };

        const decision = deps.limiter.hit(key, limit);
        if (!decision.allowed) {
          finish(429);
          return jsonResponse({ error: 'rate_limited' }, {
            status: 429,
            headers: { 'Retry-After': String(decision.retryAfterSeconds), 'Cache-Control': 'no-store' },
          });
        }
        return yield* Effect.onExit(httpEffect, (exit) =>
          Effect.sync(() => finish(Exit.isSuccess(exit) ? exit.value.status : 500, surface === 'POST /mcp' ? mcpRefusalNoteOf(request) : null)));
      }),
    { global: true },
  );
}

export const publicMcpFunnelLayer = makePublicMcpFunnelLayer({
  limiter: createFixedWindowLimiter(),
  audit: emitActivityEntry,
  usage: publicMcpUsage,
});
