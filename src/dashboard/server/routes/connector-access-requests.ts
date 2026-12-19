/**
 * Connector access-request routes (PAN-5686 FR-6 to FR-9).
 *
 * `POST /api/connectors/access-request` is reachable only inside a
 * connector-request secure channel (mode `04`), which the machine accepts only
 * from the directory's WebRTC transport. The channel proves the connector's
 * key and carries the request id and the SAS. The first POST creates a
 * pending request (201); later POSTs on a new channel with the same request id
 * and key report it (202) until root decides in Needs-you. Once approved, the
 * next POST mints the `connector` token bound to the proved key, exactly as
 * the pairing exchange does, and forgets the request (200). No token is minted
 * for a request root has not approved (FR-8).
 *
 * `GET /api/connectors/access-requests` and `POST /api/connectors/access-requests/:id/approve`
 * or `/deny` (FR-10, FR-11) are root only, like the other connector routes: the
 * Needs-you card lists pending requests with their SAS and records root's decision.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, type HttpServerResponse } from 'effect/unstable/http';

import {
  CONNECTOR_SCOPE_CHOICES,
  createAccessToken,
  findActiveChannelTokenByKey,
  listActiveRecordsOfKind,
  revokeAccessToken,
  type AccessTokenScope,
} from '../../../lib/access-tokens.js';
import { UUID_V4 } from '../../../lib/access-token-records.js';
import { emitActivityEntry } from '../../../lib/activity-logger.js';
import { type ChannelMarker, channelOfRequest } from '../channel-peer.js';
import {
  type ConnectorAccessRequestBody,
  decideConnectorAccessRequest,
  forgetConnectorAccessRequest,
  listPendingConnectorAccessRequests,
  submitConnectorAccessRequest,
} from '../connector-access-requests.js';
import { CONNECT_PLATFORMS, type ConnectPlatform } from '../connector-pairing.js';
import { jsonResponse } from '../http-helpers.js';
import { type CredentialKind, noStore, rejectNonRoot } from './connectors.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { buildEnvironmentDescriptor } from './environment.js';

const MAX_NAME_LENGTH = 64;
const REQUEST_ID = /^[0-9a-f]{32}$/;

function answer(body: unknown, status = 200): HttpServerResponse.HttpServerResponse {
  return noStore(jsonResponse(body, { status }));
}

/**
 * Connector scopes as asked → deduplicated, `read:state` always on, in CONNECTOR_SCOPE_CHOICES
 * order; or an error message when any entry is not a connector scope choice. Shared by the
 * connector's request body (FR-6) and root's approval (PAN-6218 FR-12).
 */
function normalizeConnectorScopes(asked: readonly unknown[]): AccessTokenScope[] | string {
  for (const scope of asked) {
    if (!(CONNECTOR_SCOPE_CHOICES as readonly unknown[]).includes(scope)) {
      return `scope ${JSON.stringify(scope)} is not allowed; choose from ${CONNECTOR_SCOPE_CHOICES.join(', ')}`;
    }
  }
  return CONNECTOR_SCOPE_CHOICES.filter((scope) => scope === 'read:state' || asked.includes(scope));
}

/** FR-6: `{ v: 1, clientId, name, platform, scopes }` → the request body, or an error message. */
function parseAccessRequestBody(text: string): ConnectorAccessRequestBody | string {
  let value: unknown;
  try {
    value = text ? JSON.parse(text) : null;
  } catch {
    return 'body is not JSON';
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'body must be an object';
  const body = value as Record<string, unknown>;
  if (body.v !== 1) return 'v must be 1';
  if (typeof body.clientId !== 'string' || !UUID_V4.test(body.clientId)) return 'clientId must be a UUID v4';
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (name === '' || name.length > MAX_NAME_LENGTH) return `name must be a string of 1-${MAX_NAME_LENGTH} characters`;
  if (!(CONNECT_PLATFORMS as readonly unknown[]).includes(body.platform)) return `platform must be one of ${CONNECT_PLATFORMS.join(', ')}`;
  if (!Array.isArray(body.scopes)) return 'scopes must be an array';
  const scopes = normalizeConnectorScopes(body.scopes);
  if (typeof scopes === 'string') return scopes;
  return { clientId: body.clientId, name, platform: body.platform as ConnectPlatform, scopes };
}

/** One row per request: the decision replaces "asks to connect", which takes it out of Needs you. */
function accessRequestActivityId(requestId: string): string {
  return `connector-access-request:${requestId}`;
}

/**
 * The connector's access request, separated from the route so tests can pass
 * the channel marker directly. `channel` must be a connector-request marker.
 */
export async function handleConnectorAccessRequest(
  bodyText: string,
  channel: ChannelMarker | null,
): Promise<HttpServerResponse.HttpServerResponse> {
  if (channel?.mode !== 'connector-request' || !channel.requestId || !channel.approvalSas) {
    return answer({ error: 'connector access requests are accepted only inside a connector-request channel' }, 403);
  }
  const body = parseAccessRequestBody(bodyText);
  if (typeof body === 'string') return answer({ error: body }, 400);

  const requestId = channel.requestId;
  const outcome = submitConnectorAccessRequest({ requestId, keyHex: channel.remoteKeyHex, code: channel.approvalSas, body });
  switch (outcome.kind) {
    case 'created':
      emitActivityEntry({ id: accessRequestActivityId(requestId), source: 'dashboard', level: 'info', audience: 'feed', needsYou: true, message: `Bot "${body.name}" asks to connect` });
      return answer({ v: 1, status: 'pending', requestId, created: true }, 201);
    case 'pending':
      return answer({ v: 1, status: 'pending', requestId }, 202);
    case 'denied':
      return answer({ error: 'the machine owner denied this connector request', code: 'request-denied' }, 403);
    case 'key-mismatch':
      return answer({ error: 'this request id belongs to another connector key', code: 'key-mismatch' }, 409);
    case 'full':
      return answer({ error: 'this machine has too many pending connector requests', code: 'too-many-requests' }, 429);
    case 'approved':
      break;
  }

  const { request } = outcome;
  // Never revoke or shadow a record holding the channel's own key (PAN-4835 D-2).
  if (findActiveChannelTokenByKey(channel.remoteKeyHex) !== null) {
    return answer({ error: 'this link key is already paired with this machine; connect again with a new key', code: 'link-key-in-use' }, 409);
  }
  const { token, record } = await createAccessToken({
    name: request.name,
    scopes: request.scopes,
    kind: 'connector',
    connectorKey: channel.remoteKeyHex,
    clientId: request.clientId,
  });
  forgetConnectorAccessRequest(requestId);

  const replaced = listActiveRecordsOfKind('connector').filter((other) => other.clientId === request.clientId && other.id !== record.id);
  for (const other of replaced) await revokeAccessToken(other.id);

  emitActivityEntry({
    source: 'dashboard',
    level: 'info',
    audience: 'feed',
    message: `Connected bot "${request.name}" after approval`,
    details: JSON.stringify({ tokenId: record.id, clientId: request.clientId, replaced: replaced.length }),
  });
  const descriptor = await buildEnvironmentDescriptor();
  return answer({ v: 1, status: 'approved', token, tokenId: record.id, scopes: record.scopes, descriptor });
}

/** FR-10: root lists pending requests, oldest first, with their SAS. */
export function handleConnectorAccessRequestList(credentialKind: CredentialKind): HttpServerResponse.HttpServerResponse {
  const refused = rejectNonRoot(credentialKind);
  if (refused) return refused;
  return answer({ requests: listPendingConnectorAccessRequests() });
}

/**
 * PAN-6218 FR-12: root's approval body. Empty text or an object without `scopes` → `undefined`
 * (mint what the connector asked for); `{ scopes: [...] }` → the normalized scopes; anything
 * else → an error message.
 */
function parseApprovalScopes(text: string): AccessTokenScope[] | undefined | string {
  if (text.trim() === '') return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return 'body is not JSON';
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return 'body must be an object';
  const scopes = (value as Record<string, unknown>).scopes;
  if (scopes === undefined) return undefined;
  if (!Array.isArray(scopes)) return 'scopes must be an array';
  return normalizeConnectorScopes(scopes);
}

/**
 * FR-11: root approves or denies one pending request. An approval body may carry the scopes
 * root chose (PAN-6218 FR-12); a bad body answers 400 and leaves the request pending. A denial
 * ignores the body. The root-only check runs before the body is read.
 */
export function handleConnectorAccessRequestDecision(
  credentialKind: CredentialKind,
  id: string,
  decision: 'approve' | 'deny',
  bodyText = '',
): HttpServerResponse.HttpServerResponse {
  const refused = rejectNonRoot(credentialKind);
  if (refused) return refused;
  if (!REQUEST_ID.test(id)) return answer({ error: 'no such pending request' }, 404);
  const scopes = decision === 'approve' ? parseApprovalScopes(bodyText) : undefined;
  if (typeof scopes === 'string') return answer({ error: scopes }, 400);
  const name = listPendingConnectorAccessRequests().find((request) => request.id === id)?.name;
  const result = decideConnectorAccessRequest(id, decision, scopes);
  if (result === 'unknown') return answer({ error: 'no such pending request' }, 404);
  if (result === 'not-pending') return answer({ error: 'this request was already decided' }, 409);
  emitActivityEntry({
    id: accessRequestActivityId(id),
    source: 'dashboard',
    level: 'info',
    audience: 'feed',
    message: decision === 'approve' ? `Approved bot "${name ?? 'unknown'}" to connect` : `Denied bot "${name ?? 'unknown'}" access`,
  });
  return answer({ ok: true });
}

const accessRequestRoute = HttpRouter.add(
  'POST',
  '/api/connectors/access-request',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const channel = channelOfRequest(request);
    const text = yield* request.text;
    return yield* Effect.promise(() => handleConnectorAccessRequest(text, channel));
  }),
);

const listRoute = HttpRouter.add(
  'GET',
  '/api/connectors/access-requests',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnauthorizedDashboardRequest(request);
    if (authError) return noStore(authError);
    return handleConnectorAccessRequestList(resolveRequestCredential(request)?.kind);
  }),
);

const decide = (decision: 'approve' | 'deny') =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return noStore(authError);
    const id = (yield* HttpRouter.params)['id'] ?? '';
    const text = decision === 'approve' ? yield* request.text : '';
    return handleConnectorAccessRequestDecision(resolveRequestCredential(request)?.kind, id, decision, text);
  });

const approveRoute = HttpRouter.add('POST', '/api/connectors/access-requests/:id/approve', decide('approve'));
const denyRoute = HttpRouter.add('POST', '/api/connectors/access-requests/:id/deny', decide('deny'));

export const connectorAccessRequestsRouteLayer = Layer.mergeAll(accessRequestRoute, listRoute, approveRoute, denyRoute);
