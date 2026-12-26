/**
 * PAN-6287: whose memory a memory hook route acts on. For an agent token the answer comes
 * from the token alone; body fields (`identity`, `agentId`, `agent_id`, `conversation`) never
 * change it. An internal-token request has no subject and keeps the handlers' body rules.
 */
import { basename, dirname, resolve } from 'node:path';
import type { MemoryIdentity } from '@overdeck/contracts';
import type { HttpServerRequest } from 'effect/unstable/http';

import { getAgentState, type AgentState } from '../../../lib/agents/agent-state-read.js';
import { memoryIdentityForConversation } from '../../../lib/memory/conversation-identity.js';
import { getConversationByName, type LegacyConversation } from '../../../lib/overdeck/conversations.js';
import { sessionFilePath } from '../../../lib/runtimes/storage/claude-code.js';
import { hasDashboardInternalToken, resolveRequestCredential } from './dashboard-auth.js';
import { agentTokenIdentity, bodySessionId, type AgentTokenIdentity } from './self-or-internal.js';

/** A null field means the server could not resolve it; callers must not fall back to the body. */
export interface MemoryHookSubject {
  identity: MemoryIdentity | null;
  transcriptPath: string | null;
}

export interface MemoryHookSubjectDeps {
  getAgentState: (agentId: string) => AgentState | null;
  getConversationByName: (name: string) => LegacyConversation | null;
}

const defaultDeps: MemoryHookSubjectDeps = { getAgentState, getConversationByName };
const UNRESOLVED: MemoryHookSubject = { identity: null, transcriptPath: null };

/** PAN-6287: a workspace directory's project id, mirroring the `feature-<issue>` workspace layout. */
export function inferProjectId(workspacePath: string): string {
  const workspaceName = basename(workspacePath);
  if (workspaceName.startsWith('feature-')) return basename(dirname(dirname(workspacePath)));
  return basename(workspacePath);
}

/** The memory identity a work/review/test/plan agent's own state names for `sessionId`. */
export function memoryIdentityFromAgentState(state: AgentState, sessionId: string): MemoryIdentity {
  return {
    projectId: inferProjectId(state.workspace),
    workspaceId: basename(state.workspace),
    issueId: state.issueId,
    runId: state.id,
    sessionId,
    agentRole: state.role,
    agentHarness: state.harness ?? 'claude-code',
  };
}

export function memoryHookSubjectForToken(
  token: AgentTokenIdentity,
  sessionId: string,
  deps: MemoryHookSubjectDeps = defaultDeps,
): MemoryHookSubject {
  if (token.agentKind === 'agent') {
    const state = deps.getAgentState(token.agentId);
    if (!state) return UNRESOLVED;
    return {
      identity: memoryIdentityFromAgentState(state, sessionId),
      transcriptPath: resolve(sessionFilePath(state.workspace, sessionId)),
    };
  }
  const conversation = deps.getConversationByName(token.agentId);
  if (!conversation) return UNRESOLVED;
  return {
    identity: memoryIdentityForConversation(conversation, sessionId),
    transcriptPath: resolve(sessionFilePath(conversation.cwd, sessionId)),
  };
}

/** The request's subject; undefined when no agent token authorized it. */
export function memoryHookSubject(
  request: HttpServerRequest.HttpServerRequest,
  body: Record<string, unknown>,
  deps: MemoryHookSubjectDeps = defaultDeps,
): MemoryHookSubject | undefined {
  if (hasDashboardInternalToken(request)) return undefined;
  const token = agentTokenIdentity(resolveRequestCredential(request));
  if (token === null) return undefined;
  const sessionId = bodySessionId(body);
  return sessionId ? memoryHookSubjectForToken(token, sessionId, deps) : UNRESOLVED;
}
