/**
 * PAN-6286: who a message route speaks for, from the request's credential.
 *
 * Every HTTP door that writes to an agent or a conversation builds its `PromptSender` here, so the
 * prompt guard (`prompt-guard.ts`) judges the real caller. Without one, delivery would use the
 * dashboard process's own identity, which the guard accepts as the operator.
 *
 * - The operator's own credentials speak as the operator: a trusted local caller with no credential
 *   (the request gate admitted it), the internal token, the root session, a paired device or phone,
 *   and an `odk_` token with `admin`.
 * - An agent or conversation token speaks as that agent or conversation, with the identity a
 *   forwarded `pan tell` has (`selfJobEnv`), so both doors get the same answer. A token whose agent
 *   is gone is refused.
 * - A linked machine's operator speaks as the operator, and so does a token with `admin`. When the
 *   owner said that the machine or app is somebody else's, it has its own id (PAN-7886). The agents
 *   of a linked machine get a `machine:` id: a remote agent id is never looked up here, because a local agent may have the same name.
 * - A connector, an OAuth client, a scoped token and a teammate get an id of their own. The guard
 *   takes those as "not the operator".
 *
 * `closesDecision` is separate from the sender: only a person at this machine's dashboard or CLI, or at
 * a paired device or phone, answers an open `pan ask`. An `odk_` token does not, whatever its scopes,
 * and neither does a linked machine's operator, whose own credential cannot be checked here. The
 * `x-overdeck-sender` header is never read: a caller can set it.
 */
import type { HttpServerRequest } from 'effect/http';
import { DASHBOARD_RESUME_NOTE } from '@overdeck/contracts';

import { scopeSatisfies } from '../../lib/access-tokens.js';
import { originOfSender, runWithMessageOrigin, type MessageOriginInfo } from '../../lib/agents/message-origin.js';
import { senderFromEnv, tokensFromLaunchMetadata } from '../../lib/terminal-backends/prompt-guard.js';
import type { PromptSender } from '../../lib/terminal-backends/types.js';
import { getAgentState } from '../../lib/agents/agent-state-read.js';
import { getConversationByName } from '../../lib/overdeck/conversations.js';
import { jsonResponse } from './http-helpers.js';
import { type DashboardCredential, resolveRequestCredential } from './routes/dashboard-auth.js';
import { foreignPeerOf } from './services/peer-owners.js';
import { selfCallerFromCredential, type SelfCallerDeps, type SelfCallerResult } from './self-caller.js';

export interface MessageCaller {
  readonly sender: PromptSender;
  /** The operator's own credential on this machine: its message answers an open `pan ask`. */
  readonly closesDecision: boolean;
}

export type MessageCallerResult =
  | { readonly ok: true; readonly caller: MessageCaller }
  | Extract<SelfCallerResult, { ok: false }>;

const defaultDeps: SelfCallerDeps = { getAgentState, getConversationByName };

function operator(closesDecision: boolean): MessageCallerResult {
  return { ok: true, caller: { sender: senderFromEnv({}), closesDecision } };
}

function named(id: string): MessageCallerResult {
  return { ok: true, caller: { sender: { id }, closesDecision: false } };
}

/** The operator of a linked machine or an `admin` token, as long as the owner did not say that it is somebody else's. */
function ownPeer(credential: DashboardCredential): MessageCallerResult {
  const foreign = foreignPeerOf(credential);
  return foreign === null ? operator(false) : named(foreign);
}

/** A teammate, also when the owner approved the message later (PAN-7885). */
export function memberMessageCaller(login: string): MessageCaller {
  return { sender: { id: `member:${login}` }, closesDecision: false };
}

export function messageCallerFromCredential(
  credential: DashboardCredential | null,
  deps: SelfCallerDeps = defaultDeps,
): MessageCallerResult {
  if (credential === null) return operator(true);
  switch (credential.kind) {
    case 'internal-token':
    case 'root-session':
    case 'device':
    case 'phone':
      return operator(true);
    case 'machine':
      return credential.actor === 'operator'
        ? ownPeer(credential)
        : named(`machine:${credential.environmentId}/${credential.actor.agentId}`);
    case 'connector':
      return named(`connector:${credential.clientId}`);
    case 'member':
      return { ok: true, caller: memberMessageCaller(credential.login) };
    case 'token':
      break;
  }
  if (credential.agentId === undefined) {
    if (credential.oauthClientId !== undefined) return named(`oauth:${credential.oauthClientId}`);
    return scopeSatisfies(credential.scopes, 'admin') ? ownPeer(credential) : named(`token:${credential.tokenId}`);
  }
  const self = selfCallerFromCredential(credential, deps);
  if (!self.ok) return self;
  const { caller } = self;
  const id = caller.agentKind === 'agent' ? caller.agentId : caller.tmuxSession ?? `conv-${caller.agentId}`;
  const sender = senderFromEnv(
    { OVERDECK_AGENT_ID: id, ...(caller.issueId === null ? {} : { OVERDECK_ISSUE_ID: caller.issueId }) },
    (senderId) => tokensFromLaunchMetadata(deps.getAgentState(senderId)),
  );
  return { ok: true, caller: { sender, closesDecision: false } };
}

/** `messageCallerFromCredential` for a request, with the refusal as its HTTP answer. */
export function messageCallerForRequest(
  request: HttpServerRequest.HttpServerRequest,
): { ok: true; caller: MessageCaller } | { ok: false; response: ReturnType<typeof jsonResponse> } {
  const result = messageCallerFromCredential(resolveRequestCredential(request));
  return result.ok ? result : { ok: false, response: jsonResponse(result.body, { status: result.status }) };
}

/**
 * PAN-7204: for a route that resumes or restarts an agent with an optional
 * `message`. `resumeAgent` and `restartAgent` deliver that text without its
 * sender, so `run` gives what they deliver the origin of the request's sender.
 * Without a message, or with the text of a Resume button, it is Overdeck's own.
 */
export function messageOriginForRequest(
  request: HttpServerRequest.HttpServerRequest,
  message: string | undefined,
): { ok: true; run: <T>(deliver: () => Promise<T>) => Promise<T> } | { ok: false; response: ReturnType<typeof jsonResponse> } {
  let origin: MessageOriginInfo = { origin: 'system', senderId: null };
  if (message && message !== DASHBOARD_RESUME_NOTE) {
    const from = messageCallerForRequest(request);
    if (!from.ok) return from;
    origin = { origin: originOfSender(from.caller.sender), senderId: from.caller.sender.id };
  }
  return { ok: true, run: (deliver) => runWithMessageOrigin(origin, deliver) };
}
