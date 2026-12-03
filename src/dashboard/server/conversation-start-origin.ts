/**
 * PAN-5849 D1: who is starting a conversation, from the request's credential,
 * its `x-overdeck-sender` header and (for a credential-less browser) its
 * `Sec-Fetch-Site` header. Unlike `actorForSender`/`tokenLinkActor`, a
 * conversation pane (`conv-*`) or a conversation-kind token counts as an agent:
 * the palette must show the Flywheel's handoffs as agent-made.
 */
import type { HttpServerRequest } from 'effect/unstable/http';
import { startOriginForSender, type ConversationStartOrigin } from '../../lib/overdeck/conversation-started-by.js';
import { SENDER_HEADER } from './linked-conversation-proxy.js';
import { type DashboardCredential, resolveRequestCredential } from './routes/dashboard-auth.js';
import { getHeaderFromMap, type HeaderMap } from './routes/origin-validation.js';

/** D1, first match wins. Never throws. */
export function conversationStartOrigin(
  credential: DashboardCredential | null,
  headers: { sender?: string; secFetchSite?: string },
): ConversationStartOrigin {
  // 1. A per-agent MCP token (PAN-4927).
  if (credential?.kind === 'token' && credential.agentId) return { startedBy: 'agent', callerName: credential.agentId };
  // 2. A linked machine: its actor stamp says operator or agent; no local caller row.
  if (credential?.kind === 'machine') return { startedBy: credential.actor === 'operator' ? 'operator' : 'agent' };
  // 3. Any other presented credential is the operator's.
  if (credential && credential.kind !== 'internal-token') return { startedBy: 'operator' };
  // 4. A local caller with no credential (or the internal token): the sender header decides.
  const fromSender = startOriginForSender(headers.sender);
  if (fromSender) return fromSender;
  // 5. A browser adds Sec-Fetch-Site; a script (curl, Node fetch) does not.
  return headers.secFetchSite?.trim() ? { startedBy: 'operator' } : { startedBy: 'unknown' };
}

export function conversationStartOriginForRequest(request: HttpServerRequest.HttpServerRequest): ConversationStartOrigin {
  const headers = request.headers as HeaderMap;
  return conversationStartOrigin(resolveRequestCredential(request), {
    sender: getHeaderFromMap(headers, SENDER_HEADER),
    secFetchSite: getHeaderFromMap(headers, 'sec-fetch-site'),
  });
}
