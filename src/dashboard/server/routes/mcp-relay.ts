/**
 * Operator routes for Public MCP through the overdeck.ai relay (PAN-5494 FR-1 to FR-3).
 *
 * - `GET /api/mcp/relay` answers the relay switch, hostname, URL, one state, an operator
 *   message, the certificate expiry and retry time, and `ctAlert` from the Certificate
 *   Transparency watch (S-G, PAN-5496), read from disk so it shows while the relay is off.
 * - `PUT /api/mcp/relay` with `{ enabled: true }` reads the signed-in account, claims the
 *   relay hostname from the account service, saves `mcp.public.relay` and applies it to the
 *   relay service. `{ enabled: false }` saves the switch off and never reads the account.
 *
 * Root-only: the remote request gate keeps these `admin` (no `route-scopes.ts` row), and each
 * handler further admits only the internal token or the root session. Primary-only: a peer
 * dashboard runs no tunnel, so it refuses both `PUT` bodies and writes nothing. No answer is
 * cacheable, and no answer or log line carries the account's access token.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { claimMcpHostname, type McpHostnameResult } from '../../../lib/account/client.js';
import { readAccount, type AccountRecord } from '../../../lib/account/store.js';
import { hostsMachineLinks } from '../../../lib/boot-gates.js';
import { isPublicMcpEnabled, isPublicMcpRelayEnabled, publicMcpRelayHostname } from '../../../lib/mcp/public-mcp.js';
import { savePublicMcpRelay } from '../../../lib/mcp/public-mcp-write.js';
import type { RelayCertificateStatus } from '../../../lib/mcp/relay/cert-manager.js';
import { relayCertDir } from '../../../lib/mcp/relay/cert-store.js';
import { readRelayCtAlert } from '../../../lib/mcp/relay/ct-state.js';
import { jsonResponse } from '../http-helpers.js';
import {
  applyMcpRelayConfig,
  getMcpRelayCertificateStatus,
  getMcpRelayTunnelStatus,
  type McpRelayTunnelStatus,
} from '../services/mcp-relay-service.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

export type McpRelayRouteState = 'off' | 'connecting' | 'certificate' | 'online' | 'error';

export interface McpRelayRouteStatus {
  enabled: boolean; // mcp.public.enabled && mcp.public.relay.enabled
  hostname: string | null;
  url: string | null; // `https://${hostname}/mcp`, or null without a hostname
  state: McpRelayRouteState;
  error: string | null; // a message for the operator, never a code, token or ticket
  certificateExpiresAt: string | null; // ISO notAfter of the serving certificate
  certificateRetryAt: string | null; // ISO time of the next certificate attempt during a back-off
  ctAlert: boolean | null; // PAN-5496: null = no Certificate Transparency check on record, true = an unexpired certificate this machine did not obtain
}

export interface McpRelayRouteDeps {
  readAccount: () => Promise<AccountRecord | null>;
  claim: (baseUrl: string, token: string) => Promise<McpHostnameResult>;
  save: (patch: { enabled: boolean; hostname?: string }) => Promise<void>;
  apply: () => Promise<boolean>;
  hostsRelay: () => boolean;
  isEnabled: () => boolean; // isPublicMcpEnabled() && isPublicMcpRelayEnabled()
  hostname: () => string | null;
  tunnel: () => McpRelayTunnelStatus;
  certificate: () => RelayCertificateStatus;
  ctAlert: (hostname: string) => Promise<boolean | null>;
}

export const NOT_PRIMARY_MESSAGE = 'Only the primary dashboard on this machine can run the overdeck.ai relay.';
export const NO_HOSTNAME_MESSAGE = 'No relay hostname is saved. Turn the relay off and on again.';
export const SIGNED_OUT_MESSAGE = 'Sign in to overdeck.ai first: Settings → Anywhere → Account.';
export const ACCOUNT_UNREADABLE_MESSAGE = 'The overdeck.ai account file could not be read. Sign in again.';
export const UNAUTHORIZED_MESSAGE = 'The account service no longer accepts this device. Sign in to overdeck.ai again.';
export const UNREACHABLE_MESSAGE = 'The account service could not be reached. Try again.';
export const CONFIG_WRITE_MESSAGE = 'Could not save the relay setting in ~/.overdeck/config.yaml.';
export const ROOT_ONLY = 'only the internal token or the root session can change the MCP relay';
export const BAD_BODY = 'body must be { enabled: boolean }';

function json(data: unknown, status = 200): HttpServerResponse.HttpServerResponse {
  return HttpServerResponse.setHeader(jsonResponse(data, { status }), 'Cache-Control', 'no-store');
}

/** The gate's answer, then a 403 unless the request carries a root credential. */
function rejectRequest(request: HttpServerRequest.HttpServerRequest, mutation: boolean): HttpServerResponse.HttpServerResponse | null {
  const authError = mutation ? rejectUnsafeDashboardMutationRequest(request) : rejectUnauthorizedDashboardRequest(request);
  if (authError) return HttpServerResponse.setHeader(authError, 'Cache-Control', 'no-store');
  const kind = resolveRequestCredential(request)?.kind;
  return kind === 'internal-token' || kind === 'root-session' ? null : json({ error: ROOT_ONLY }, 403);
}

/** D-4: the first matching row wins. */
export function relayRouteStatus(input: {
  enabled: boolean; hostname: string | null; hostsRelay: boolean; tunnel: McpRelayTunnelStatus; cert: RelayCertificateStatus;
  ctAlert: boolean | null;
}): McpRelayRouteStatus {
  const { enabled, hostname, tunnel, cert } = input;
  const at = (state: McpRelayRouteState, error: string | null): McpRelayRouteStatus => ({
    enabled, hostname, url: hostname ? `https://${hostname}/mcp` : null, state, error,
    certificateExpiresAt: cert.expiresAt, certificateRetryAt: cert.nextAttemptAt, ctAlert: input.ctAlert,
  });
  if (!enabled) return at('off', null);
  if (!input.hostsRelay) return at('error', NOT_PRIMARY_MESSAGE);
  if (hostname === null) return at('error', NO_HOSTNAME_MESSAGE);
  if (tunnel.state === 'error') return at('error', tunnel.error?.message ?? null);
  if (tunnel.state === 'online' && tunnel.hasCertificate) return at('online', null);
  if (tunnel.state === 'online') return at('certificate', cert.error?.message ?? null);
  return at('connecting', null);
}

type PutOutcome = { status: number; body: unknown };

const refusal = (status: number, error: string, message: string): PutOutcome => ({ status, body: { error, message } });

/** Maps a failed hostname claim to its D-6 row. */
function claimRefusal(failure: Exclude<McpHostnameResult, { ok: true }>): PutOutcome {
  switch (failure.kind) {
    case 'relay_addon_required': return refusal(403, 'relay_addon_required', failure.message);
    case 'unauthorized': return refusal(409, 'unauthorized', UNAUTHORIZED_MESSAGE);
    case 'unreachable': return refusal(502, 'account_unreachable', UNREACHABLE_MESSAGE);
    case 'refused': return refusal(
      failure.status >= 500 ? 502 : 409,
      failure.error,
      failure.message ?? `The account service refused the relay hostname (HTTP ${failure.status}, ${failure.error}).`,
    );
  }
}

export function makeMcpRelayRouteLayer(overrides: Partial<McpRelayRouteDeps> = {}) {
  const deps: McpRelayRouteDeps = {
    readAccount,
    claim: (baseUrl, token) => claimMcpHostname(baseUrl, token),
    save: savePublicMcpRelay,
    apply: applyMcpRelayConfig,
    hostsRelay: () => hostsMachineLinks(),
    isEnabled: () => isPublicMcpEnabled() && isPublicMcpRelayEnabled(),
    hostname: publicMcpRelayHostname,
    tunnel: getMcpRelayTunnelStatus,
    certificate: getMcpRelayCertificateStatus,
    ctAlert: (hostname) => readRelayCtAlert(relayCertDir(), hostname, Date.now()),
    ...overrides,
  };

  async function currentStatus(): Promise<McpRelayRouteStatus> {
    const hostname = deps.hostname();
    const ctAlert = hostname === null ? null : await deps.ctAlert(hostname).catch(() => null);
    return relayRouteStatus({
      enabled: deps.isEnabled(), hostname, hostsRelay: deps.hostsRelay(),
      tunnel: deps.tunnel(), cert: deps.certificate(), ctAlert,
    });
  }

  /** The D-6 sequence after validation. Never rejects: every failure maps to a row. */
  async function change(enabled: boolean): Promise<PutOutcome> {
    if (!deps.hostsRelay()) return refusal(409, 'not_primary', NOT_PRIMARY_MESSAGE);
    let patch: { enabled: boolean; hostname?: string } = { enabled: false };
    if (enabled) {
      let account: AccountRecord | null;
      try {
        account = await deps.readAccount();
      } catch {
        return refusal(500, 'account_unreadable', ACCOUNT_UNREADABLE_MESSAGE);
      }
      if (account === null) return refusal(409, 'signed_out', SIGNED_OUT_MESSAGE);
      const claimed = await deps.claim(account.baseUrl, account.accessToken)
        .catch((): McpHostnameResult => ({ ok: false, kind: 'unreachable', detail: 'claim failed' }));
      if (!claimed.ok) return claimRefusal(claimed);
      patch = { enabled: true, hostname: claimed.hostname };
    }
    try {
      await deps.save(patch);
    } catch {
      return refusal(500, 'config_write_failed', CONFIG_WRITE_MESSAGE);
    }
    await deps.apply().catch(() => console.warn('[mcp-relay] apply failed'));
    return { status: 200, body: await currentStatus() };
  }

  // Single flight: each PUT waits for the previous one, so claim, save and apply never interleave.
  let chain: Promise<unknown> = Promise.resolve();
  const serialized = (enabled: boolean): Promise<PutOutcome> => {
    const next = chain.then(() => change(enabled));
    chain = next.catch(() => undefined);
    return next;
  };

  const getRoute = HttpRouter.add('GET', '/api/mcp/relay', httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rejected = rejectRequest(request, false);
    if (rejected) return rejected;
    return json(yield* Effect.promise(() => currentStatus()));
  })));

  const putRoute = HttpRouter.add('PUT', '/api/mcp/relay', httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const rejected = rejectRequest(request, true);
    if (rejected) return rejected;
    const text = yield* request.text;
    let body: unknown;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    const enabled = body && typeof body === 'object' ? (body as { enabled?: unknown }).enabled : undefined;
    if (typeof enabled !== 'boolean') return json({ error: BAD_BODY }, 400);
    const outcome = yield* Effect.promise(() => serialized(enabled));
    return json(outcome.body, outcome.status);
  })));

  return Layer.mergeAll(getRoute, putRoute);
}

export const mcpRelayRouteLayer = makeMcpRelayRouteLayer();
