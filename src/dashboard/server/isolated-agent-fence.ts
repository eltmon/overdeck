/**
 * PAN-5754: what an isolated agent's own token may not do.
 *
 * An isolated agent holds only its own agent token, so that token's reach is the isolation
 * boundary. Scopes alone are too wide: an `operate` or `tell` token could otherwise drive an
 * unisolated session, which holds the operator's rights. While isolation is on, a token whose role
 * is isolated (`isIsolatedTokenRole`; a token with no role counts as isolated) is refused:
 * - on `/ws/terminal` and `/ws/forward` (attaching to or typing into a pane);
 * - on every route that starts an unisolated conversation (`FENCED_ROUTES`), and on operator-wide
 *   writes: order books, shared skill packs and overrides, recovery holds, self-update, UI open;
 * - on a write to a conversation, or a message to an agent, that is not an allowed target.
 *
 * Allowed targets (`isolatedTargetAllowed`) are the caller itself, its parent (the agent or
 * conversation that started a worker, or the conversation that launched a lane), the agents and
 * lanes it started, and any agent of its own issue (the work agent, its specialists and its
 * foreman). An operator conversation linked to the same issue is not a target. The same rule
 * judges the forwarded `pan tell` (`self-cli-argv.ts`), so both doors agree.
 *
 * The remote request gate and the upgrade handlers call `isolatedAgentFence` right after the
 * credential resolves, beside `linkActorFence`; it stays synchronous (state reads are sync).
 */
import { agentIsolationEnabled, isIsolatedTokenRole } from '../../lib/agent-isolation/config.js';
import { getAgentState } from '../../lib/agents/agent-state-read.js';
import { normalizeAgentId } from '../../lib/agents/identity.js';
import type { AgentTokenRole } from '../../lib/mcp/agent-token.js';
import { getConversationByName } from '../../lib/overdeck/conversations.js';
import type { DashboardCredential } from './routes/dashboard-auth.js';

export const ISOLATED_FENCED = 'isolated-fenced';
export const ISOLATED_FENCED_MESSAGE =
  'An isolated agent cannot reach this: its token may act only for itself, its parent, the agents it started and its own issue\'s agents';

export interface FenceAgentFacts {
  issueId: string | null;
  parentId: string | null;
}

export interface FenceConversationFacts {
  name: string;
  tmuxSession: string;
  issueId: string | null;
  parentName: string | null;
}

export interface IsolatedFenceDeps {
  agent(id: string): FenceAgentFacts | null;
  conversation(name: string): FenceConversationFacts | null;
  isolationEnabled(): boolean;
}

const defaultDeps: IsolatedFenceDeps = {
  agent(id) {
    const state = getAgentState(id);
    return state ? { issueId: state.issueId || null, parentId: state.parentId ?? null } : null;
  },
  conversation(name) {
    const conversation = getConversationByName(name);
    return conversation
      ? { name: conversation.name, tmuxSession: conversation.tmuxSession, issueId: conversation.issueId, parentName: conversation.parentConversationName }
      : null;
  },
  isolationEnabled: agentIsolationEnabled,
};

export interface IsolatedCaller {
  agentId: string;
  agentKind: 'agent' | 'conversation';
}

/** The isolated agent a credential speaks for, or null when it is not an isolated agent token (or isolation is off). */
export function isolatedCallerOf(credential: DashboardCredential | null, deps: Pick<IsolatedFenceDeps, 'isolationEnabled'> = defaultDeps): IsolatedCaller | null {
  if (credential?.kind !== 'token' || !credential.agentId) return null;
  if (credential.agentKind !== 'agent' && credential.agentKind !== 'conversation') return null;
  if (credential.role !== undefined && !isIsolatedTokenRole(credential.role as AgentTokenRole)) return null;
  if (!deps.isolationEnabled()) return null;
  return { agentId: credential.agentId, agentKind: credential.agentKind };
}

/** The names a target may be addressed by, resolved like `pan tell`: an agent id or issue id, or a conversation name or `conv-` session. */
type ResolvedTarget =
  | { kind: 'agent'; id: string; facts: FenceAgentFacts }
  | { kind: 'conversation'; facts: FenceConversationFacts };

function normalized(id: string): string | null {
  try {
    return normalizeAgentId(id);
  } catch {
    return null;
  }
}

function resolveTarget(raw: string, deps: IsolatedFenceDeps): ResolvedTarget | null {
  if (!raw || raw.startsWith('@')) return null;
  const conversationNames = raw.startsWith('conv-') ? [raw, raw.slice('conv-'.length)] : [raw];
  for (const name of conversationNames) {
    const facts = deps.conversation(name);
    if (facts) return { kind: 'conversation', facts };
  }
  const id = normalized(raw);
  const facts = id ? deps.agent(id) : null;
  return id && facts ? { kind: 'agent', id, facts } : null;
}

const same = (a: string | null | undefined, b: string | null | undefined): boolean =>
  typeof a === 'string' && typeof b === 'string' && a !== '' && a.toLowerCase() === b.toLowerCase();

/** True when an isolated caller may send to, or change, `target` (see the module header). */
export function isolatedTargetAllowed(caller: IsolatedCaller, target: string, deps: IsolatedFenceDeps = defaultDeps): boolean {
  const resolved = resolveTarget(target, deps);
  if (resolved === null) return false;

  if (caller.agentKind === 'agent') {
    const self = deps.agent(caller.agentId);
    if (resolved.kind === 'agent') {
      return resolved.id === caller.agentId
        || same(resolved.id, self?.parentId)
        || same(resolved.facts.parentId, caller.agentId)
        || (self !== null && same(resolved.facts.issueId, self.issueId));
    }
    const conversation = resolved.facts;
    return same(self?.parentId, conversation.name) || same(self?.parentId, conversation.tmuxSession);
  }

  const self = deps.conversation(caller.agentId);
  if (self === null) return false;
  const selfNames = [self.name, self.tmuxSession];
  if (resolved.kind === 'agent') {
    return selfNames.some((name) => same(resolved.facts.parentId, name))
      || (self.issueId !== null && same(resolved.facts.issueId, self.issueId));
  }
  const conversation = resolved.facts;
  return conversation.name === self.name
    || same(conversation.name, self.parentName)
    || same(conversation.parentName, self.name);
}

const FENCED_SOCKETS: ReadonlySet<string> = new Set(['/ws/terminal', '/ws/forward']);

/** Routes that start an unisolated conversation, or change operator-wide state. */
const FENCED_ROUTES: ReadonlySet<string> = new Set([
  'POST /api/conversations',
  'POST /api/fleet/conversations',
  'POST /api/machines/work/conversations',
  'POST /api/machines/work/projects',
  'POST /api/backend-restart-recovery/resume-all',
  'POST /api/backend-restart-recovery/dismiss',
  'POST /api/backend-restart-recovery/stop',
  'POST /api/usage-limit-hold/resume-all',
  'POST /api/usage-limit-hold/stop',
  'POST /api/versions/self/update',
  'DELETE /api/versions/self/update',
  'POST /api/ui/open',
]);

/** Path prefixes whose writes change state every session reads (order books, shared skills). */
const FENCED_WRITE_PREFIXES: readonly string[] = ['/api/orders', '/api/skills/'];

const CONVERSATION_PREFIX = '/api/conversations/';
const AGENT_MESSAGE_PATH = /^\/api\/agents\/([^/]+)\/(?:message|tell|send-now)$/;

/**
 * `'isolated-fenced'` when this request must be refused, else null. `pathname` is the gate's path
 * in the case the client sent; fixed segments compare case-insensitively, names as sent.
 */
export function isolatedAgentFence(
  credential: DashboardCredential | null,
  method: string,
  pathname: string,
  deps: IsolatedFenceDeps = defaultDeps,
): typeof ISOLATED_FENCED | null {
  const caller = isolatedCallerOf(credential, deps);
  if (caller === null) return null;
  const lower = pathname.toLowerCase();
  if (FENCED_SOCKETS.has(lower)) return ISOLATED_FENCED;
  if (FENCED_ROUTES.has(`${method} ${lower}`)) return ISOLATED_FENCED;
  if (method === 'GET' || method === 'HEAD') return null;
  if (FENCED_WRITE_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`))) return ISOLATED_FENCED;

  if (lower.startsWith(CONVERSATION_PREFIX)) {
    const name = decodeSegment(pathname.slice(CONVERSATION_PREFIX.length).split('/', 1)[0] ?? '');
    return name !== null && isolatedTargetAllowed(caller, name, deps) ? null : ISOLATED_FENCED;
  }
  const agentMessage = AGENT_MESSAGE_PATH.exec(lower);
  if (agentMessage) {
    const id = decodeSegment(pathname.split('/')[3] ?? '');
    return id !== null && isolatedTargetAllowed(caller, id, deps) ? null : ISOLATED_FENCED;
  }
  return null;
}

function decodeSegment(segment: string): string | null {
  if (segment === '') return null;
  try {
    return decodeURIComponent(segment);
  } catch {
    return null;
  }
}
