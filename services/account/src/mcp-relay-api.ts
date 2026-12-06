/**
 * MCP relay routes (PAN-5490; PRD PAN-5058 D-2, D-4, D-14): claim and release the calling device's relay
 * hostname, and issue the 10-minute relay ticket the machine presents to the relay instead of its device token.
 *
 * Guard order (D-3): device token (401, or 403 grant_expired) → per-device rate limit (429, bucket
 * 'mcp-relay', keyed on the device, never the IP) → relay add-on (403 relay_addon_required) → route work.
 * The rate limit is counted here, after authentication, because a ROUTES bucket counts by IP before
 * the handler runs. The ticket route then needs MCP_RELAY_TICKET_KEY (503) and an active hostname (404).
 *
 * PAN-5495: the EAB route mints one Google Trust Services EAB key for the machine's fallback CA. After the
 * guard it needs GTS_SERVICE_ACCOUNT_JSON (503 gts_not_configured) and an active hostname (404), then counts
 * the per-device 'mcp-relay-eab' bucket last, so a refused request never uses a key slot. No key is stored or logged.
 */
import {
  decodeRelayTicketKey,
  RELAY_ADDON_REQUIRED_MESSAGE,
  RELAY_HOSTNAME_LIMIT_MESSAGE,
  signRelayTicket,
  TICKET_TTL_MS,
  type RelayTicketPayload,
} from '../../../packages/contracts/src/mcp-relay.ts';
import { sha256Hex } from './crypto.ts';
import { authenticateRequest, type DeviceAuth } from './devices.ts';
import type { Handler, RequestContext } from './env.ts';
import { mintExternalAccountKey, parseGtsConfig } from './gts-eab.ts';
import { json, noContent } from './http.ts';
import { claimHostname, findActiveHostname, releaseHostnamesForDevice } from './mcp-hostnames.ts';
import { hit } from './rate-limit.ts';

type GuardResult = { ok: true; auth: DeviceAuth } | { ok: false; response: Response };

async function relayGuard(req: Request, rc: RequestContext): Promise<GuardResult> {
  const result = await authenticateRequest(req, rc);
  if (!result.ok) return result;
  const verdict = await hit(rc, 'mcp-relay', await sha256Hex(`device:${result.auth.deviceId}`));
  if (!verdict.ok) {
    return {
      ok: false,
      response: json({ error: 'rate_limited' }, 429, { 'Retry-After': String(Math.max(1, Math.ceil(verdict.retryAfterS))) }),
    };
  }
  if (!result.auth.entitlement.relay) {
    return { ok: false, response: json({ error: 'relay_addon_required', message: RELAY_ADDON_REQUIRED_MESSAGE }, 403) };
  }
  return result;
}

/** POST /v1/mcp-hostname: 201 with a new hostname, 200 with the device's active one, 409 at the account limit (D-5). */
export const claimHostnameHandler: Handler = async (req, rc) => {
  const guard = await relayGuard(req, rc);
  if (!guard.ok) return guard.response;
  const result = await claimHostname(rc, guard.auth.userId, guard.auth.deviceId);
  if (!result.ok) return json({ error: 'hostname_limit', message: RELAY_HOSTNAME_LIMIT_MESSAGE }, 409);
  return json({ hostname: result.hostname.hostname }, result.created ? 201 : 200);
};

/** DELETE /v1/mcp-hostname: releases the device's active hostname; 204 also when none was active (D-4, D-5). */
export const releaseHostnameHandler: Handler = async (req, rc) => {
  const guard = await relayGuard(req, rc);
  if (!guard.ok) return guard.response;
  await releaseHostnamesForDevice(rc, guard.auth.deviceId).run();
  return noContent();
};

/** POST /v1/mcp-relay/ticket: a relay ticket for the device's active hostname, valid TICKET_TTL_MS (FR-7). */
export const issueTicketHandler: Handler = async (req, rc) => {
  const guard = await relayGuard(req, rc);
  if (!guard.ok) return guard.response;
  const key = decodeRelayTicketKey(rc.env.MCP_RELAY_TICKET_KEY);
  if (key === null) return json({ error: 'relay_not_configured' }, 503);
  const active = await findActiveHostname(rc, guard.auth.deviceId);
  if (active === null) return json({ error: 'no_hostname' }, 404);
  const iat = rc.deps.now();
  const payload: RelayTicketPayload = {
    v: 1,
    hostname: active.hostname,
    userId: guard.auth.userId,
    deviceId: guard.auth.deviceId,
    iat,
    exp: iat + TICKET_TTL_MS,
  };
  return json({ ticket: await signRelayTicket(key, payload), hostname: active.hostname, expiresAt: payload.exp });
};

/** POST /v1/mcp-relay/eab: a one-time Google Trust Services EAB key for the device's relay certificate (PAN-5495). */
export const issueEabHandler: Handler = async (req, rc) => {
  const guard = await relayGuard(req, rc);
  if (!guard.ok) return guard.response;
  const config = parseGtsConfig(rc.env);
  if (config === null) return json({ error: 'gts_not_configured' }, 503);
  if ((await findActiveHostname(rc, guard.auth.deviceId)) === null) return json({ error: 'no_hostname' }, 404);
  const verdict = await hit(rc, 'mcp-relay-eab', await sha256Hex(`device:${guard.auth.deviceId}`));
  if (!verdict.ok) return json({ error: 'rate_limited' }, 429, { 'Retry-After': String(Math.max(1, Math.ceil(verdict.retryAfterS))) });
  const minted = await mintExternalAccountKey(config, rc.deps.fetch, rc.deps.now());
  if (!minted.ok) return json({ error: 'gts_unavailable', detail: minted.detail }, 502);
  return json({ keyId: minted.keyId, hmacKey: minted.hmacKey });
};
