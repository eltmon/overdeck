/**
 * PAN-7886: the routes behind "Belongs to" in the settings. Only a person at this dashboard may ask or change whose a
 * linked machine or a connected app is: with a machine's, an app's or an agent's credential, and with the internal
 * token, both answer 403.
 *
 * - `GET /api/peer-owners`: the stored facts, after one look at what the account's directory proves.
 * - `PUT /api/peer-owners` `{ peer, owner }`: the owner's word, or `null` for not set. A change to `other` closes what the
 *   peer has open, after the fact is stored.
 */
import type { PeerOwnersResponse } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';

import { emitActivityEntry } from '../../../lib/activity-logger.js';
import { mcpOAuthService } from '../../../lib/mcp/oauth-service.js';
import { forgetPeerOwner, listPeerOwners, sayPeerOwner } from '../../../lib/overdeck/peer-owner-records.js';
import { jsonResponse } from '../http-helpers.js';
import { isPersonCredential } from '../person-credential.js';
import { currentDirectoryClient } from '../services/directory-client.js';
import { closePeerConnections, livePeers, proveOwnMachines } from '../services/peer-owners.js';
import { type DashboardCredential, rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

interface Answer { readonly status: number; readonly body: unknown }

const PERSON_ONLY: Answer = { status: 403, body: { error: 'Only a person at this dashboard can see or change whose a machine or an app is.' } };
const WHOSE = { mine: 'belongs to you', other: 'belongs to somebody else', unset: 'has no owner set' };

const noStore = (response: HttpServerResponse.HttpServerResponse) => HttpServerResponse.setHeader(response, 'Cache-Control', 'no-store');
const answered = ({ status, body }: Answer) => noStore(jsonResponse(body, { status }));

export function handlePeerOwners(credential: DashboardCredential | null): Answer {
  if (!isPersonCredential(credential)) return PERSON_ONLY;
  proveOwnMachines(currentDirectoryClient()?.status().machines ?? []);
  const body: PeerOwnersResponse = { owners: Object.fromEntries(listPeerOwners().map(({ peer, owner, proof }) => [peer, { owner, proof }])) };
  return { status: 200, body };
}

/** Empty for a text that is no JSON, which the check of its fields answers. */
function changeOf(text: string): { peer?: unknown; owner?: unknown } {
  try {
    return (JSON.parse(text) as { peer?: unknown; owner?: unknown } | null) ?? {};
  } catch {
    return {};
  }
}

export async function handlePeerOwnerChange(credential: DashboardCredential | null, bodyText: string): Promise<Answer> {
  if (!isPersonCredential(credential)) return PERSON_ONLY;
  const { peer, owner } = changeOf(bodyText);
  if (typeof peer !== 'string' || (owner !== 'mine' && owner !== 'other' && owner !== null)) {
    return { status: 400, body: { error: "the body must be { peer, owner } with owner 'mine', 'other' or null" } };
  }
  // The access token of an app ends between two refreshes, and its sign-in does not.
  const name = livePeers().get(peer)
    ?? (await mcpOAuthService.listSignIns()).find(({ clientId }) => `oauth:${clientId}` === peer)?.clientName;
  if (name === undefined) return { status: 404, body: { error: 'This machine or app is not connected any more.' } };
  if (owner === null) forgetPeerOwner(peer);
  else sayPeerOwner(peer, owner, Date.now());
  if (owner === 'other') closePeerConnections(peer);
  emitActivityEntry({ source: 'dashboard', level: 'info', audience: 'feed', message: `"${name}" ${WHOSE[owner ?? 'unset']} now`, details: JSON.stringify({ peer, owner }) });
  return { status: 200, body: { ok: true } };
}

export const peerOwnersRouteLayer = Layer.mergeAll(
  HttpRouter.add('GET', '/api/peer-owners', httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnauthorizedDashboardRequest(request);
    return authError ? noStore(authError) : answered(handlePeerOwners(resolveRequestCredential(request)));
  }))),
  HttpRouter.add('PUT', '/api/peer-owners', httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const authError = rejectUnsafeDashboardMutationRequest(request);
    if (authError) return noStore(authError);
    const text = yield* request.text;
    return answered(yield* Effect.promise(() => handlePeerOwnerChange(resolveRequestCredential(request), text)));
  }))),
);
