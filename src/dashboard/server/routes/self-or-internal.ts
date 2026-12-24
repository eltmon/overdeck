/**
 * PAN-5754 D-16 (FR-8): the routes hooks and in-pane helpers call accept either the internal
 * token or an agent token that speaks only for itself.
 *
 * An isolated agent holds no internal token, so its hooks send its own agent token. Such a
 * token passes only when its agent (or conversation) is the route's subject:
 * - path-keyed routes (`/api/agents/:id/...`): the subject is `:id` — an agent id, or a
 *   conversation's name or tmux session;
 * - session-keyed hook routes (`session_id` in the body): the server resolves the session's
 *   owner in both the agent and conversation indexes and compares each with the token. A session
 *   with no owner in either index passes only when the body's own agent claim is the token's agent
 *   (a fresh session); a session owned by anyone else in either index is refused.
 * A token speaking for anyone else gets 403 `{ code: 'not-self' }`; every other credential,
 * including none, gets 401. The internal token still passes everywhere it did.
 */
import type { HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { normalizeAgentId } from '../../../lib/agents/identity.js';
import { assertMemorySafeSegment } from '../../../lib/memory/paths.js';
import { getConversationByClaudeSessionId, getConversationByName } from '../../../lib/overdeck/conversations.js';
import { jsonResponse } from '../http-helpers.js';
import { selfCallerFromCredential, type SelfCallerDeps } from '../self-caller.js';
import { credentialScopes, hasDashboardInternalToken, resolveRequestCredential, type DashboardCredential } from './dashboard-auth.js';

export const NOT_SELF = { error: 'an agent token can act only for its own agent', code: 'not-self' } as const;

export type SelfAuthResult = { ok: true } | { ok: false; response: HttpServerResponse.HttpServerResponse };

export interface AgentTokenIdentity {
  agentId: string;
  agentKind: 'agent' | 'conversation';
}

export interface SelfSubjectDeps {
  conversationTmuxSession: (name: string) => string | null;
  conversationNameForSession: (sessionId: string) => string | null;
}

const defaultDeps: SelfSubjectDeps = {
  conversationTmuxSession: (name) => getConversationByName(name)?.tmuxSession ?? null,
  conversationNameForSession: (sessionId) => getConversationByClaudeSessionId(sessionId)?.name ?? null,
};

const ok: SelfAuthResult = { ok: true };
const unauthorized = (): SelfAuthResult => ({ ok: false, response: jsonResponse({ error: 'unauthorized' }, { status: 401 }) });
const notSelf = (): SelfAuthResult => ({ ok: false, response: jsonResponse(NOT_SELF, { status: 403 }) });

/** The agent or conversation an agent token names, or null for any other credential. */
export function agentTokenIdentity(credential: DashboardCredential | null): AgentTokenIdentity | null {
  if (credential?.kind !== 'token' || typeof credential.agentId !== 'string' || credential.agentId === '') return null;
  if (credential.agentKind !== 'agent' && credential.agentKind !== 'conversation') return null;
  return { agentId: credential.agentId, agentKind: credential.agentKind };
}

function normalizedAgentId(id: string): string | null {
  try {
    return normalizeAgentId(id);
  } catch {
    return null;
  }
}

/** True when `subject` (an agent id, or a conversation name or tmux session) is the token's own owner. */
export function tokenSpeaksFor(token: AgentTokenIdentity, subject: string, deps: SelfSubjectDeps = defaultDeps): boolean {
  if (!subject) return false;
  if (token.agentKind === 'agent') return normalizedAgentId(subject) === token.agentId;
  return subject === token.agentId || subject === deps.conversationTmuxSession(token.agentId);
}

/** Path-keyed routes: the internal token, or an agent token for `subjectAgentId` itself. */
export function authorizeInternalOrSelfAgent(
  request: HttpServerRequest.HttpServerRequest,
  subjectAgentId: string | null,
  deps: SelfSubjectDeps = defaultDeps,
): SelfAuthResult {
  if (hasDashboardInternalToken(request)) return ok;
  const token = agentTokenIdentity(resolveRequestCredential(request));
  if (token === null) return unauthorized();
  return subjectAgentId !== null && tokenSpeaksFor(token, subjectAgentId, deps) ? ok : notSelf();
}

/**
 * Session-keyed hook routes: the internal token, or an agent token whose agent or conversation
 * owns `sessionId`. `claimedAgentId` (a body's own agent id field, when it has one) must also be
 * the token's own.
 */
export async function authorizeInternalOrSessionOwner(
  request: HttpServerRequest.HttpServerRequest,
  sessionId: string | null,
  resolveAgentIdBySessionId: (sessionId: string) => Promise<string | null>,
  claimedAgentId: string | null = null,
  deps: SelfSubjectDeps = defaultDeps,
): Promise<SelfAuthResult> {
  if (hasDashboardInternalToken(request)) return ok;
  const token = agentTokenIdentity(resolveRequestCredential(request));
  if (token === null) return unauthorized();
  if (!sessionId || !isSafeSessionId(sessionId)) return notSelf();
  if (claimedAgentId && !tokenSpeaksFor(token, claimedAgentId, deps)) return notSelf();
  // PAN-6287: the two indexes are independent, so read both before accepting either. A pipeline
  // agent's own conversation row carries the agent's id as its name.
  const agentOwner = await resolveAgentIdBySessionId(sessionId);
  const conversationOwner = deps.conversationNameForSession(sessionId);
  if (agentOwner && !tokenSpeaksFor(token, agentOwner, deps)) return notSelf();
  if (conversationOwner && conversationOwner !== token.agentId) return notSelf();
  // A brand-new session may not be indexed yet when its first hook posts (session start, the
  // first memory inject). The body's own agent claim, already checked to be the token's, then
  // names the subject; the handler acts for that agent. A session owned by anyone else is refused.
  return agentOwner || conversationOwner || claimedAgentId ? ok : notSelf();
}

/** PAN-6287: a session id becomes a file name, so it must be one path segment. */
function isSafeSessionId(sessionId: string): boolean {
  try {
    assertMemorySafeSegment(sessionId, 'sessionId');
    return true;
  } catch {
    return false;
  }
}

/** A body's string field, or null. */
export function bodyString(body: Record<string, unknown>, ...keys: string[]): string | null {
  for (const key of keys) {
    const value = body[key];
    if (typeof value === 'string' && value !== '') return value;
  }
  return null;
}

/** The body's session id under either key; null when it is absent or the two keys disagree (PAN-6287). */
export function bodySessionId(body: Record<string, unknown>): string | null {
  const snake = bodyString(body, 'session_id');
  const camel = bodyString(body, 'sessionId');
  return snake && camel && snake !== camel ? null : snake ?? camel;
}

/** Cheap pre-check before reading a body: the internal token or some agent token. */
export function hasInternalOrAgentToken(request: HttpServerRequest.HttpServerRequest): boolean {
  return hasDashboardInternalToken(request) || agentTokenIdentity(resolveRequestCredential(request)) !== null;
}

/**
 * PAN-5754 WI-14: `POST /api/issues/:id/complete-planning`. Its `operate` scope row admits agent
 * tokens through the gate (an isolated planner's stop hook), so the handler keeps everything else
 * from widening: an agent token passes only as the `plan` agent of that issue; any other credential
 * must hold `admin`; an uncredentialed request is one the gate already trusted as local, as today.
 * PAN-7326: the issue's own work agent also passes while `inlinePlanPending`, which the route sets
 * only for an inline request whose spec is still provisional, so it can finalize its plan once.
 * Returns a refusal response, or null to proceed.
 */
export function refuseCompletePlanning(
  request: HttpServerRequest.HttpServerRequest,
  issueId: string,
  callerDeps?: SelfCallerDeps,
  options: { inlinePlanPending?: boolean } = {},
): HttpServerResponse.HttpServerResponse | null {
  const credential = resolveRequestCredential(request);
  if (credential === null) return null;
  if (agentTokenIdentity(credential) !== null) {
    const caller = selfCallerFromCredential(credential, callerDeps);
    const roles = options.inlinePlanPending === true ? ['plan', 'work'] : ['plan'];
    if (caller.ok && caller.caller.role !== null && roles.includes(caller.caller.role) && caller.caller.issueId?.toLowerCase() === issueId.toLowerCase()) return null;
    return jsonResponse({ error: 'only the issue\'s own planner may complete its planning', code: 'not-self' }, { status: 403 });
  }
  if (credentialScopes(credential).includes('admin')) return null;
  return jsonResponse({ error: 'completing planning needs an admin credential', code: 'admin-required' }, { status: 403 });
}

/**
 * PAN-5754 WI-27: `POST /api/conversations/:name/control-ack` (the pi extension acks a control
 * message). Its `tell` row admits any tell-scoped token, so a request with a credential must be
 * the internal token, an admin credential, or an agent token for `:name` itself. An uncredentialed
 * request is one the gate already trusted as local, as today.
 */
export function authorizeControlAck(request: HttpServerRequest.HttpServerRequest, name: string): SelfAuthResult {
  const credential = resolveRequestCredential(request);
  if (credential === null || credentialScopes(credential).includes('admin')) return ok;
  return authorizeInternalOrSelfAgent(request, name);
}

/**
 * PAN-5754 WI-27: `POST /api/specialists/:name/auto-complete`. An agent token passes only as a
 * `review` or `test` agent whose own issue is the body's issue; other credentials keep today's
 * internal-token check (the caller runs it when this returns null).
 */
export function refuseAgentAutoComplete(
  request: HttpServerRequest.HttpServerRequest,
  bodyIssueId: unknown,
  callerDeps?: SelfCallerDeps,
): HttpServerResponse.HttpServerResponse | 'not-an-agent-token' | null {
  const credential = resolveRequestCredential(request);
  if (agentTokenIdentity(credential) === null) return 'not-an-agent-token';
  const caller = selfCallerFromCredential(credential, callerDeps);
  const role = caller.ok ? caller.caller.role : null;
  const issue = caller.ok ? caller.caller.issueId : null;
  if ((role === 'review' || role === 'test') && typeof bodyIssueId === 'string' && issue !== null && issue.toLowerCase() === bodyIssueId.toLowerCase()) return null;
  return jsonResponse({ error: 'only a review or test agent of this issue may auto-complete it', code: 'not-self' }, { status: 403 });
}
