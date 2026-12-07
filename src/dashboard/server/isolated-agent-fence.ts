/**
 * PAN-5754: what an isolated agent's own token may not do.
 *
 * An isolated agent holds only its own agent token, so that token's reach is the isolation
 * boundary. Scopes alone are too wide: an `operate` or `tell` token could otherwise drive an
 * unisolated session, which holds the operator's rights. While isolation is on, a token whose role
 * is isolated (`isIsolatedTokenRole`; a token with no role counts as isolated) is refused:
 * - on `/ws/terminal` and `/ws/forward` (attaching to or typing into a pane);
 * - on every route that starts an unisolated conversation (`FENCED_ROUTES`), and on operator-wide
 *   writes: order books, shared skill packs and overrides, recovery holds, self-update, UI open,
 *   the machine-wide notification pause;
 * - on a write to a conversation, a message to an agent, or a worker or lane stop, that is not an
 *   allowed target;
 * - on a read of a conversation that is not an allowed target (PAN-6231), by any spelling the read
 *   handlers resolve (a stored name, a `conv-` pane name, a numeric row id, or a Claude session
 *   id); the conversation list stays readable, but another conversation's messages, tool bodies,
 *   `about`, diffs or changes do not;
 * - on the cross-conversation read feeds (pending-input, palette and fleet search, the needs-you
 *   feeds, push history, agent requests), which draw content from every conversation;
 * - on `/api/agents/<id>/conversation[/…]` for an agent that is not an allowed target.
 *
 * Allowed targets (`isolatedTargetAllowed`) are the caller itself, its parent (the agent or
 * conversation that started a worker, or the conversation that launched a lane), the agents and
 * lanes it started, and any agent of its own issue (the work agent, its specialists and its
 * foreman). An operator conversation linked to the same issue is not a target. The same rule
 * judges the forwarded `pan tell` (`self-cli-argv.ts`), so both doors agree.
 *
 * The remote request gate and the upgrade handlers call `isolatedAgentFence` right after the
 * credential resolves, beside `linkActorFence`; it stays synchronous (state reads are sync).
 *
 * What an isolated agent starts must be isolated as well, so it starts work only through its own
 * doors (`/api/self/workers`, `/api/self/lanes`, forwarded verbs): the bare and fleet start routes
 * are fenced, and `isolatedLaunchRefusal` refuses a body that picks a machine, a placement, a
 * directory, or a harness (directly, or through a model's provider) without an OS sandbox.
 */
import { getHarnessBehavior } from '@overdeck/contracts';

import { agentIsolationEnabled, isIsolatedTokenRole } from '../../lib/agent-isolation/config.js';
import { getAgentState } from '../../lib/agents/agent-state-read.js';
import { normalizeAgentId } from '../../lib/agents/identity.js';
import type { AgentTokenRole } from '../../lib/mcp/agent-token.js';
import { loadConfigSync } from '../../lib/config-yaml.js';
import { getConversationByName } from '../../lib/overdeck/conversations.js';
import { getBuiltInDefaultHarness, getProviderForModel } from '../../lib/providers.js';
import type { RuntimeName } from '../../lib/runtimes/types.js';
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
  return isolatedTargetFor(caller, target, deps) !== null;
}

/**
 * The canonical id of `target` (`agent-…`, or `conv-<name>` for a conversation) when the caller may
 * reach it, else null. A forwarded command runs with this id, never the caller's own spelling, so it
 * acts on exactly the target the fence approved.
 */
export function isolatedTargetFor(caller: IsolatedCaller, target: string, deps: IsolatedFenceDeps = defaultDeps): string | null {
  const resolved = resolveTarget(target, deps);
  if (resolved === null) return null;
  const canonical = resolved.kind === 'agent' ? resolved.id : `conv-${resolved.facts.name}`;
  return targetPermitted(caller, resolved, deps) ? canonical : null;
}

function targetPermitted(caller: IsolatedCaller, resolved: ResolvedTarget, deps: IsolatedFenceDeps): boolean {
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

/** True when `harness` runs agents in an OS sandbox Overdeck configures (`os-sandbox`). */
export function harnessIsSandboxed(harness: string): boolean {
  try {
    return getHarnessBehavior(harness as RuntimeName).capabilities.agentIsolation === 'os-sandbox';
  } catch {
    return false;
  }
}

/** The harness `model` launches on without an explicit pick: its provider's default (`resolveHarness`). */
export function defaultHarnessForModel(model: string): string {
  const provider = getProviderForModel(model).name;
  return loadConfigSync().config.providerHarnesses?.[provider] ?? getBuiltInDefaultHarness(provider) ?? 'claude-code';
}

export interface LaunchChoiceDeps {
  harnessForModel(model: string): string;
  isolationEnabled(): boolean;
}

const defaultLaunchDeps: LaunchChoiceDeps = { harnessForModel: defaultHarnessForModel, isolationEnabled: agentIsolationEnabled };

export const ISOLATED_LAUNCH = 'isolated-launch';

/**
 * Why an isolated caller may not start what `body` asks for, or null. `placementFields` are the
 * body fields that choose where the new session runs (always `machine` and `needs`; a lane adds
 * `at` and `project`).
 */
export function isolatedLaunchRefusal(
  credential: DashboardCredential | null,
  body: Record<string, unknown>,
  placementFields: readonly string[] = ['machine', 'needs'],
  deps: LaunchChoiceDeps = defaultLaunchDeps,
): { code: typeof ISOLATED_LAUNCH; error: string } | null {
  if (isolatedCallerOf(credential, deps) === null) return null;
  const refuse = (error: string): { code: typeof ISOLATED_LAUNCH; error: string } => ({ code: ISOLATED_LAUNCH, error });
  for (const field of placementFields) {
    if (body[field] !== undefined && body[field] !== null) return refuse(`an isolated agent cannot set ${field}: what it starts runs on this machine, in its own workspace`);
  }
  const harness = typeof body['harness'] === 'string' ? body['harness'] : typeof body['model'] === 'string' ? deps.harnessForModel(body['model']) : null;
  if (harness !== null && !harnessIsSandboxed(harness)) {
    return refuse(`an isolated agent can start only a harness with an OS sandbox, and this request would start ${harness}`);
  }
  return null;
}

const FENCED_SOCKETS: ReadonlySet<string> = new Set(['/ws/terminal', '/ws/forward']);

/** Routes that start an unisolated conversation, or change operator-wide state. */
const FENCED_ROUTES: ReadonlySet<string> = new Set([
  'POST /api/conversations',
  'POST /api/workers',
  'POST /api/lanes',
  'POST /api/backend-restart-recovery/resume-all',
  'POST /api/backend-restart-recovery/dismiss',
  'POST /api/backend-restart-recovery/stop',
  'POST /api/usage-limit-hold/resume-all',
  'POST /api/usage-limit-hold/stop',
  'POST /api/plan-usage/refresh',
  'POST /api/versions/self/update',
  'DELETE /api/versions/self/update',
  'POST /api/ui/open',
  'POST /api/notifications/pause', // PAN-6264: a machine-wide pause is operator-wide state
  'POST /api/machines/dev-servers/stop', // PAN-6047: a linked machine's operator stops a dev server here
]);

/**
 * Path prefixes whose writes change state every session reads (order books, shared skills), start
 * work on a chosen machine (the fleet and linked-machine work doors), or act on any held session
 * (the per-entry usage-limit hold writes, PAN-6057). Home's draft attachments (PAN-6034) only feed
 * `POST /api/conversations`, which is fenced, so their writes are fenced too.
 */
const FENCED_WRITE_PREFIXES: readonly string[] = ['/api/orders', '/api/skills/', '/api/fleet/', '/api/machines/work/', '/api/usage-limit-hold/', '/api/conversation-drafts/'];

const CONVERSATION_PREFIX = '/api/conversations/';
/** `/api/agents/<id>/…` messages and `/api/workers/<id>/stop`: the third segment names an agent. */
const AGENT_TARGET_PATH = /^\/api\/(?:agents\/[^/]+\/(?:message|tell|send-now)|workers\/[^/]+\/stop)$/;
/** `/api/agents/<id>/conversation[/…]`: a read of that agent's conversation and its tool bodies (PAN-6231). */
const AGENT_CONVERSATION_READ_PATH = /^\/api\/agents\/[^/]+\/conversation(?:\/.*)?$/;
/** `/api/lanes/<name>/stop`: the third segment names a lane conversation. */
const LANE_STOP_PATH = /^\/api\/lanes\/[^/]+\/stop$/;
/**
 * Cross-conversation read feeds (PAN-6231): each returns content or needs-you text drawn from
 * every conversation, so it cannot be scoped by a path segment. An isolated agent has no need to
 * read across conversations, so these are fenced for it outright, on any method.
 */
const FENCED_READ_FEEDS: ReadonlySet<string> = new Set([
  '/api/conversations/pending-input',
  '/api/palette/search',
  '/api/fleet/search',
  '/api/machines/conversations',
  '/api/machines/needs-you',
  '/api/fleet/needs-you',
  '/api/needs-you',
  '/api/push/history',
  '/api/agent-requests',
]);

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
  // PAN-6231: the cross-conversation read feeds, whatever the method.
  if (FENCED_READ_FEEDS.has(lower)) return ISOLATED_FENCED;

  // PAN-6231: a read of a specific conversation is held to the caller's own targets, like a write
  // is, so it cannot read another conversation by any spelling the handlers resolve (a stored
  // name, a `conv-` pane name, a numeric row id, or a Claude session id). The segment is judged by
  // `isolatedTargetAllowed`, which is true only for the caller's own target conversation and false
  // for every other value, so an id or pane name that the handler would resolve to someone else's
  // transcript is refused here. A missing segment is the list (`GET /api/conversations`) and stays
  // open; the `archived`/`auto-settle-on-merge` metadata lists resolve to no target and are fenced
  // (an isolated agent does not need them). A write keeps its stricter rule below.
  if (lower.startsWith(CONVERSATION_PREFIX)) {
    const name = decodeSegment(pathname.slice(CONVERSATION_PREFIX.length).split('/', 1)[0] ?? '');
    if (method === 'GET' || method === 'HEAD') {
      return name === null || isolatedTargetAllowed(caller, name, deps) ? null : ISOLATED_FENCED;
    }
    return name !== null && isolatedTargetAllowed(caller, name, deps) ? null : ISOLATED_FENCED;
  }

  // PAN-6231: `/api/agents/<id>/conversation[/tool-body/…]` returns that agent's transcript.
  if (AGENT_CONVERSATION_READ_PATH.test(lower)) {
    const target = decodeSegment(pathname.split('/')[3] ?? '');
    return target !== null && isolatedTargetAllowed(caller, target, deps) ? null : ISOLATED_FENCED;
  }

  if (method === 'GET' || method === 'HEAD') return null;
  if (FENCED_WRITE_PREFIXES.some((prefix) => lower === prefix || lower.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`))) return ISOLATED_FENCED;

  if (AGENT_TARGET_PATH.test(lower) || LANE_STOP_PATH.test(lower)) {
    const target = decodeSegment(pathname.split('/')[3] ?? '');
    return target !== null && isolatedTargetAllowed(caller, target, deps) ? null : ISOLATED_FENCED;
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
