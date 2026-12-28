/**
 * HTTP remote control of a linked conversation (PAN-4650 WI-6, D-4650-4,
 * D-4650-6).
 *
 * A global middleware catches `/api/conversations/@<envOrLabel>/<ownerName>[/<rest>]`
 * (raw or percent-encoded as `%40<env>%2F<name>`), resolves the link, and
 * forwards `METHOD /api/conversations/<ownerName><rest>?<query>` to the owner
 * through the link with the link token and an actor stamp. Status,
 * `content-type` and body come back unchanged, except that an error names its
 * machine in a settings path (`link-client.ts`, PAN-7826); bodies are buffered
 * up to 32 MiB. So every frontend call that builds `/api/conversations/${name}/…`
 * works unchanged for a linked row, and the owner's own scope table decides
 * what is allowed.
 *
 * It acts only on requests the remote request gate admits (it re-checks, so
 * it never depends on middleware order), and only on the path the gate judged:
 * `linkedRequestTarget` reads the path as the router does and never through a
 * URL parser, which would resolve `..` segments the gate does not. That prefix is in no route-scope row,
 * so it needs `admin`: a machine credential arriving over a channel cannot use
 * it, and no request hops through two links. PAN-4887: a paired phone's own
 * channel is not a chained hop, so it is admitted here; every other channel
 * caller (a linked machine, a connector) is still refused (PAN-4651 D-4651-17).
 *
 * A write (anything but GET/HEAD) goes to the owner as the operator, so it is
 * refused unless it carries a header-borne credential (the CLI's internal
 * token, an API token or a paired phone's channel credential, none of which a
 * cross-site page can attach) or a trusted Origin/Referer (the dashboard's own
 * fetches). A loopback browser request passes the remote gate without a
 * credential; this is what stops another web page from writing to a linked
 * conversation.
 *
 * After the owner answers 2xx to `POST …/archive`, the proxy drops that row
 * from this machine's linked cache, so the list stops showing it at once
 * instead of after the owner's next heartbeat (PAN-4918 D-14, D-15).
 */
import { Effect } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import type { AccessTokenScope } from '../../lib/access-tokens.js';
import {
  LinkForwardTooLargeError,
  linkForward,
  LinkUnavailableError,
  type LinkActorInit,
  type LinkForwardInit,
  type LinkForwardResponse,
} from '../../lib/anywhere/link-client.js';
import { getLink, type MachineLink } from '../../lib/anywhere/link-store.js';
import { deleteLinkedConversation } from '../../lib/overdeck/linked-conversations.js';
import type { LinkActor } from '../../lib/anywhere/link-actor.js';
import { isOperatorConversation } from '../../lib/terminal-backends/prompt-guard.js';
import { type ChannelMarker, channelOfRequest } from './channel-peer.js';
import { jsonResponse } from './http-helpers.js';
import { remoteGateRejection } from './remote-request-gate.js';
import { gatePathnameCased, routerRawPath } from './route-scopes.js';
import { credentialScopes, type DashboardCredential, ensurePeerIdentityFresh, resolveDashboardCredential, resolveRequestCredential } from './routes/dashboard-auth.js';
import { type HeaderMap, validateOriginHeaders } from './routes/origin-validation.js';

const PREFIX = '/api/conversations/';
/** Header the CLI sets to its `senderFromEnv().id` (D-4650-6). */
export const SENDER_HEADER = 'x-overdeck-sender';
const AGENT_ID = /^[A-Za-z0-9._:/-]{1,200}$/;

export interface LinkedTarget {
  /** Environment id or label. */
  target: string;
  ownerName: string;
  /** The rest of the path after the owner name, still percent-encoded ('' or '/…'). */
  rest: string;
}

function decode(segment: string): string | null {
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}

/** Parse a raw (still-encoded) request path; null when it is not a linked conversation path. */
export function parseLinkedConversationPath(rawPath: string): LinkedTarget | null {
  if (!rawPath.startsWith(PREFIX)) return null;
  const segments = rawPath.slice(PREFIX.length).split('/');
  const first = decode(segments[0] ?? '');
  if (!first?.startsWith('@')) return null;
  let target: string;
  let ownerName: string | null;
  let restSegments: string[];
  if (first.includes('/')) {
    // `%40<env>%2F<name>`: target and name arrive as one encoded segment.
    const slash = first.indexOf('/');
    target = first.slice(1, slash);
    ownerName = first.slice(slash + 1);
    restSegments = segments.slice(1);
  } else {
    target = first.slice(1);
    ownerName = decode(segments[1] ?? '');
    restSegments = segments.slice(2);
  }
  if (!target || !ownerName || ownerName.includes('/')) return null;
  // Dot segments would let a proxied path climb out of the conversation on the owner.
  if (restSegments.some((segment) => { const value = decode(segment); return value === null || value === '.' || value === '..'; })) return null;
  return { target, ownerName, rest: restSegments.length > 0 ? `/${restSegments.join('/')}` : '' };
}

const LINKED_JUDGED_PREFIX = '/api/conversations/@';

/**
 * How the proxy reads a request target (PAN-6231):
 *  - `not-linked`: the gate does not judge this a linked conversation path, so the proxy leaves it
 *    to the router.
 *  - `unparseable`: the gate judges it a linked conversation path, but the proxy cannot parse it
 *    into a target (for example a case or encoding the gate's lowercased, normalized reading
 *    accepts but `parseLinkedConversationPath` does not). The proxy must refuse such a request,
 *    never pass it to the router, because the router would run a local route that the gate scored
 *    under the weaker linked-conversation mapping.
 *  - `linked`: a target the proxy will forward.
 */
export type LinkedRequestReading =
  | { kind: 'not-linked' }
  | { kind: 'unparseable' }
  | { kind: 'linked'; target: LinkedTarget; query: string };

/**
 * Read a request target the way the router reads it and the gate judges it (`routerRawPath`,
 * `gatePathnameCased`): a target the gate judges as any other path is never a linked request,
 * whatever a URL parser would make of it. A target whose path ends at `;` or `#` is not one either.
 */
export function readLinkedRequest(requestUrl: string): LinkedRequestReading {
  // The gate's judgement decides whether this is a linked path, so the proxy and the gate never
  // disagree. A target the gate judges as any other path is not a linked request here, whatever a
  // URL parser would make of it.
  const judged = gatePathnameCased(requestUrl);
  if (judged === null || !judged.toLowerCase().startsWith(LINKED_JUDGED_PREFIX)) return { kind: 'not-linked' };
  // From here the proxy owns the request: it forwards it or refuses it, and never falls through to
  // the router (which would run a local route the gate scored under the linked-conversation mapping).
  const rawPath = routerRawPath(requestUrl);
  if (rawPath === null) return { kind: 'unparseable' };
  const after = requestUrl.slice(rawPath.length);
  // A linked request carries only an optional query after its path. Anything else (a `;` matrix
  // segment, for instance) the router would drop, so the proxy refuses it rather than guess.
  if (after !== '' && !after.startsWith('?')) return { kind: 'unparseable' };
  const target = parseLinkedConversationPath(rawPath);
  if (target === null) return { kind: 'unparseable' };
  // `after` is '' or a query; drop any fragment a query carries, which the owner never sees.
  return { kind: 'linked', target, query: after.split('#', 1)[0] ?? '' };
}

/** The linked target and query of a request, or null when it is not a linked conversation request. */
export function linkedRequestTarget(requestUrl: string): { target: LinkedTarget; query: string } | null {
  const reading = readLinkedRequest(requestUrl);
  return reading.kind === 'linked' ? { target: reading.target, query: reading.query } : null;
}

/** D-4650-6: the browser and operator CLIs act as `operator`; any other sender as that agent. */
export function actorForSender(sender: string | undefined): LinkActor | null {
  if (!sender || sender.startsWith('conv-operator-') || isOperatorConversation({ id: sender })) return 'operator';
  return AGENT_ID.test(sender) ? { agentId: sender } : null;
}

/** PAN-4927 D-9: an agent-kind agent token acts as its agent; a plain or conversation token as the operator (a conversation's `pan` does too). */
export function tokenLinkActor(credential: Extract<DashboardCredential, { kind: 'token' }>): LinkActorInit {
  return credential.agentKind === 'agent' && credential.agentId ? { agentId: credential.agentId } : 'operator';
}

export interface LinkedProxyDeps {
  getLink: (idOrEnvOrLabel: string) => Promise<MachineLink | null>;
  forward: (environmentId: string, init: LinkForwardInit) => Promise<LinkForwardResponse>;
  /** Drops one row from the linked cache after its owner archived it (PAN-4918 D-14). */
  dropLinkedRow: (environmentId: string, ownerName: string) => void;
}

const defaultDeps: LinkedProxyDeps = { getLink, forward: linkForward, dropLinkedRow: deleteLinkedConversation };

/** PAN-4918 D-15: only a successful archive changes the linked cache. */
function isSuccessfulArchive(method: string, rest: string, status: number): boolean {
  return method.toUpperCase() === 'POST' && rest === '/archive' && status >= 200 && status < 300;
}

function header(request: HttpServerRequest.HttpServerRequest, name: string): string | undefined {
  const value = (request.headers as Record<string, string | string[] | undefined>)[name];
  return Array.isArray(value) ? value[0] : value;
}

/** The refusal for a cross-site write through the proxy, or null when the request may be forwarded. */
export function crossSiteWriteRefusal(headers: HeaderMap, method: string, channel: ChannelMarker | null = null): HttpServerResponse.HttpServerResponse | null {
  const upper = method.toUpperCase();
  if (upper === 'GET' || upper === 'HEAD') return null;
  const kind = resolveDashboardCredential(headers, channel)?.kind;
  // PAN-4887: a paired phone's channel credential, like the internal token and an `odk_` token, no
  // cross-site page can attach.
  if (kind === 'internal-token' || kind === 'token' || kind === 'phone') return null;
  const origin = validateOriginHeaders(headers, method);
  return origin.ok ? null : jsonResponse({ error: origin.error }, { status: 403 });
}

/** Forward one admitted request for `target`; always answers. */
export async function forwardLinkedConversationRequest(
  input: { method: string; target: LinkedTarget; query: string; contentType?: string; sender?: string; body?: Buffer; credential?: DashboardCredential | null },
  deps: LinkedProxyDeps = defaultDeps,
): Promise<HttpServerResponse.HttpServerResponse> {
  // PAN-4651 D-4651-17: an `odk_` token is limited to its own scopes on the owner
  // (derived from the resolved credential, never a header). PAN-4927 D-9: an
  // agent-kind agent token acts as its agent there; any other token as the operator.
  // PAN-4887: a paired phone is scoped the same way and always forwards as the operator.
  const tokenCeiling = input.credential?.kind === 'token' || input.credential?.kind === 'phone'
    ? credentialScopes(input.credential).filter((scope): scope is AccessTokenScope => scope !== 'admin') as AccessTokenScope[]
    : null;
  if (input.credential?.kind === 'phone' && tokenCeiling?.length === 0) {
    return jsonResponse({ error: 'this phone has no scopes it can use on a linked machine', code: 'insufficient_scope' }, { status: 403 });
  }
  const actor = input.credential?.kind === 'token' ? tokenLinkActor(input.credential)
    : input.credential?.kind === 'phone' ? 'operator'
    : actorForSender(input.sender);
  if (actor === null) return jsonResponse({ error: `invalid ${SENDER_HEADER} header` }, { status: 400 });
  const link = await deps.getLink(input.target.target);
  if (!link || link.revokedAt !== null) {
    return jsonResponse({ error: `No machine link named ${input.target.target}`, code: 'no-link' }, { status: 503 });
  }
  const path = `${PREFIX}${encodeURIComponent(input.target.ownerName)}${input.target.rest}${input.query}`;
  try {
    const response = await deps.forward(link.environmentId, {
      method: input.method,
      path,
      ...(input.contentType ? { headers: { 'content-type': input.contentType } } : {}),
      ...(input.body && input.body.length > 0 ? { body: input.body } : {}),
      actor,
      ...(tokenCeiling ? { ceiling: tokenCeiling } : {}),
    });
    if (isSuccessfulArchive(input.method, input.target.rest, response.status)) {
      try {
        deps.dropLinkedRow(link.environmentId, input.target.ownerName);
      } catch (error) {
        // The owner archived it; the next list refetch drops the row anyway.
        console.warn(`[linked-conversation-proxy] could not drop the archived row ${input.target.ownerName}:`, (error as Error).message);
      }
    }
    const contentType = response.headers['content-type'];
    return HttpServerResponse.uint8Array(new Uint8Array(response.body), {
      status: response.status,
      ...(typeof contentType === 'string' ? { contentType } : {}),
    });
  } catch (error) {
    if (error instanceof LinkUnavailableError) return jsonResponse({ error: error.message, code: error.code }, { status: 503 });
    if (error instanceof LinkForwardTooLargeError) {
      return jsonResponse({ error: error.message, code: 'too-large' }, { status: error.side === 'request' ? 413 : 502 });
    }
    return jsonResponse({ error: `${link.label} could not be reached: ${(error as Error).message}`, code: 'machine-unreachable' }, { status: 502 });
  }
}

/**
 * A request that arrived through a secure channel never reaches a third machine (PAN-4651
 * D-4651-17), except a paired phone's own channel: it reaches its own paired machine only
 * through that channel, so it is not a chained hop (PAN-4887).
 */
export function chainedHopRefusal(channel: ChannelMarker | null, credential: DashboardCredential | null = null): HttpServerResponse.HttpServerResponse | null {
  return channel === null || credential?.kind === 'phone'
    ? null
    : jsonResponse({ code: 'no-chained-hops', error: 'a linked machine cannot reach a third machine through this one' }, { status: 403 });
}

export const linkedConversationProxyLayer = HttpRouter.middleware(
  (httpEffect) =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const reading = readLinkedRequest(request.url);
      if (reading.kind === 'not-linked') return yield* httpEffect;
      // PAN-6231: the gate judged this a linked path. If the proxy cannot parse it, refuse it here
      // rather than let the router run a local route under the linked-conversation scope mapping.
      if (reading.kind === 'unparseable') {
        return jsonResponse({ error: 'bad linked conversation path', code: 'bad-linked-path' }, { status: 400 });
      }
      const { target, query } = reading;
      const channel = channelOfRequest(request);
      const credential = resolveRequestCredential(request);
      // PAN-4651 D-4651-17: first, because token scopes now reach this prefix — no chained hops.
      const chained = chainedHopRefusal(channel, credential);
      if (chained) return chained;
      // Only requests the gate admits; the gate itself answers the rest.
      yield* Effect.promise(() => ensurePeerIdentityFresh(request));
      if (remoteGateRejection(request) !== null) return yield* httpEffect;
      const refused = crossSiteWriteRefusal(request.headers as HeaderMap, request.method, channel);
      if (refused) return refused;
      const hasBody = request.method !== 'GET' && request.method !== 'HEAD';
      const body = hasBody ? Buffer.from(yield* Effect.orElseSucceed(request.arrayBuffer, () => new ArrayBuffer(0))) : undefined;
      return yield* Effect.promise(() => forwardLinkedConversationRequest({
        method: request.method,
        target,
        query,
        contentType: header(request, 'content-type'),
        sender: header(request, SENDER_HEADER),
        credential,
        ...(body ? { body } : {}),
      }));
    }),
  { global: true },
);
