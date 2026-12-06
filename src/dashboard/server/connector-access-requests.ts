/**
 * Connector access requests (PAN-5686 FR-5, FR-7, FR-8, FR-13; AD-3, AD-8, AD-9).
 *
 * A connector without a pairing string opens a connector-request channel
 * (mode `04`) and asks this machine for access. The channel proves the
 * connector's key and gives both ends the same six-digit SAS. Each POST on
 * such a channel lands here:
 *
 *  - an unknown request id creates a `pending` request, keyed by that id, that
 *    holds the proved key and the SAS;
 *  - root approves or denies it from Needs-you;
 *  - the connector's next POST (same id, same key) learns the outcome. An
 *    approved request goes back to the route, which mints the token and then
 *    calls {@link forgetConnectorAccessRequest}.
 *
 * No token is ever minted for a request root has not approved (FR-8). At most
 * {@link MAX_PENDING_CONNECTOR_ACCESS_REQUESTS} requests are pending at once,
 * and every request expires {@link CONNECTOR_ACCESS_REQUEST_TTL_MS} after it was
 * created. Requests live only in this process's memory: a restart drops them
 * and the connector's next run creates a new one.
 */
import type { AccessTokenScope } from '../../lib/access-token-records.js';
import type { ConnectPlatform } from '../../lib/mcp/connector/connect-output.js';

export const CONNECTOR_ACCESS_REQUEST_TTL_MS = 30 * 60_000;
export const MAX_PENDING_CONNECTOR_ACCESS_REQUESTS = 5;

export type ConnectorAccessRequestStatus = 'pending' | 'approved' | 'denied';

export interface ConnectorAccessRequest {
  /** The channel's request id, 32 hex. */
  id: string;
  clientId: string;
  name: string;
  platform: ConnectPlatform;
  /** Always includes `read:state`. */
  scopes: AccessTokenScope[];
  /** The channel-proved initiator key, 64 hex. */
  keyHex: string;
  /** The SAS of the channel that created the request, `123 456`. */
  code: string;
  /** Epoch ms. */
  createdAt: number;
  /** Epoch ms: `createdAt` + TTL. */
  expiresAt: number;
  status: ConnectorAccessRequestStatus;
}

/** What `GET /api/connectors/access-requests` lists for one pending request. */
export interface ConnectorAccessRequestView {
  id: string;
  name: string;
  platform: ConnectPlatform;
  scopes: AccessTokenScope[];
  /** The SAS the bot shows. */
  code: string;
  createdAt: string;
  expiresAt: string;
}

export interface ConnectorAccessRequestBody {
  clientId: string;
  name: string;
  platform: ConnectPlatform;
  scopes: AccessTokenScope[];
}

export type SubmitOutcome =
  | { kind: 'created' }
  | { kind: 'pending' }
  | { kind: 'approved'; request: ConnectorAccessRequest }
  | { kind: 'denied' }
  | { kind: 'key-mismatch' }
  | { kind: 'full' };

const requests = new Map<string, ConnectorAccessRequest>();

function prune(now: number): void {
  for (const [id, request] of requests) {
    if (request.expiresAt <= now) requests.delete(id);
  }
}

function pendingCount(): number {
  let count = 0;
  for (const request of requests.values()) if (request.status === 'pending') count += 1;
  return count;
}

/** Handshake-time admission (FR-5): a live request id, or a new one while fewer than 5 are pending. */
export function canAdmitConnectorRequest(requestId: string): boolean {
  prune(Date.now());
  return requests.has(requestId) || pendingCount() < MAX_PENDING_CONNECTOR_ACCESS_REQUESTS;
}

/**
 * One POST on a connector-request channel. Creates a request, reports its state, or hands an
 * approved request to the caller to mint. A later body never changes a stored request.
 */
export function submitConnectorAccessRequest(input: {
  requestId: string;
  keyHex: string;
  code: string;
  body: ConnectorAccessRequestBody;
}): SubmitOutcome {
  const now = Date.now();
  prune(now);
  const existing = requests.get(input.requestId);
  if (!existing) {
    if (pendingCount() >= MAX_PENDING_CONNECTOR_ACCESS_REQUESTS) return { kind: 'full' };
    // A client asks once at a time: its new request replaces its earlier pending one (FR-13).
    for (const [id, request] of requests) {
      if (request.status === 'pending' && request.clientId === input.body.clientId) requests.delete(id);
    }
    const scopes: AccessTokenScope[] = input.body.scopes.includes('read:state')
      ? [...input.body.scopes]
      : ['read:state', ...input.body.scopes];
    requests.set(input.requestId, {
      id: input.requestId,
      clientId: input.body.clientId,
      name: input.body.name,
      platform: input.body.platform,
      scopes,
      keyHex: input.keyHex,
      code: input.code,
      createdAt: now,
      expiresAt: now + CONNECTOR_ACCESS_REQUEST_TTL_MS,
      status: 'pending',
    });
    return { kind: 'created' };
  }
  if (existing.keyHex !== input.keyHex) return { kind: 'key-mismatch' };
  if (existing.status === 'pending') return { kind: 'pending' };
  if (existing.status === 'denied') {
    requests.delete(input.requestId);
    return { kind: 'denied' };
  }
  return { kind: 'approved', request: { ...existing, scopes: [...existing.scopes] } };
}

/** The approved request was minted: forget it. */
export function forgetConnectorAccessRequest(requestId: string): void {
  requests.delete(requestId);
}

/** Pending requests, oldest first (FR-10). */
export function listPendingConnectorAccessRequests(): ConnectorAccessRequestView[] {
  prune(Date.now());
  return [...requests.values()]
    .filter((request) => request.status === 'pending')
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((request) => ({
      id: request.id,
      name: request.name,
      platform: request.platform,
      scopes: [...request.scopes],
      code: request.code,
      createdAt: new Date(request.createdAt).toISOString(),
      expiresAt: new Date(request.expiresAt).toISOString(),
    }));
}

/**
 * Root's decision (FR-11). An expired id is `unknown`. An approval may carry the scopes root
 * chose (PAN-6218 FR-12), already normalized by the route; they replace the requested scopes.
 * A denial ignores `scopes`.
 */
export function decideConnectorAccessRequest(
  id: string,
  decision: 'approve' | 'deny',
  scopes?: AccessTokenScope[],
): 'ok' | 'unknown' | 'not-pending' {
  prune(Date.now());
  const request = requests.get(id);
  if (!request) return 'unknown';
  if (request.status !== 'pending') return 'not-pending';
  if (decision === 'approve' && scopes) request.scopes = [...scopes];
  request.status = decision === 'approve' ? 'approved' : 'denied';
  return 'ok';
}

export function _resetConnectorAccessRequestsForTests(): void {
  requests.clear();
}
