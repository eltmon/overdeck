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
 *   id); so another conversation's messages, tool bodies, `about`, diffs or changes stay closed;
 * - on `/api/agents/<id>/conversation[/…]` for an agent that is not an allowed target;
 * - on every other GET by default (PAN-6231): an isolated agent may read only the routes its own
 *   tooling calls (`ISOLATED_GET_ALLOWLIST`: the conversation list — with other conversations'
 *   pending-question text stripped in the route — plan usage, the machine list, its own browser and
 *   its self namespace). A read route added later is closed to an isolated token until it is listed
 *   there on purpose, so a new leak cannot open silently. This supersedes the per-route read denials
 *   (the feeds, the agent/worker listings), which a GET would now be refused by default anyway;
 * - on `/api/issues/<id>/members` (PAN-6944) except a read of its own issue's members.
 * - on every write under `/api/epics` (PAN-7138): what the operator says about an epic is not an
 *   agent's to change; the handlers refuse it as well while isolation is off;
 * - on `PATCH /api/conversations/<name>/issue` (PAN-6985) for every target, the caller itself
 *   included, because linking widens an isolated conversation's own-issue reach.
 *
 * PAN-8187: a session that works on a job of a managed bot counts as isolated whatever its role is, and
 * also while isolation is off. It reaches the routes of `managedBotMayCall` and nothing else: no
 * conversation, no agent, no worker, no forwarded verb and no socket (`ws-auth.ts`).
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

import { agentIsolationEnabled, isIsolatedAgentCredential } from '../../lib/agent-isolation/config.js';
import { getAgentState } from '../../lib/agents/agent-state-read.js';
import { normalizeAgentId } from '../../lib/agents/identity.js';
import { loadConfigSync } from '../../lib/config-yaml.js';
import { getConversationByName } from '../../lib/overdeck/conversations.js';
import { managedBotJobOfSession } from '../../lib/overdeck/managed-bot-runner.js';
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
  /** The managed bot job a session works on, or null (PAN-8187). The stored binding when absent. */
  botJob?(caller: IsolatedCaller): string | null;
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
export function isolatedCallerOf(credential: DashboardCredential | null, deps: Pick<IsolatedFenceDeps, 'isolationEnabled' | 'botJob'> = defaultDeps): IsolatedCaller | null {
  const bot = managedBotCallerOf(credential, deps);
  if (bot !== null) return bot;
  if (!credential || !isIsolatedAgentCredential(credential)) return null;
  if (!deps.isolationEnabled()) return null;
  const token = credential as { agentId: string; agentKind: 'agent' | 'conversation' };
  return { agentId: token.agentId, agentKind: token.agentKind };
}

/** The session of a managed bot this credential speaks for, or an agent below one; else null. No setting turns it off. */
export function managedBotCallerOf(credential: DashboardCredential | null, deps: Pick<IsolatedFenceDeps, 'botJob'> = defaultDeps): IsolatedCaller | null {
  if (credential?.kind !== 'token' || !credential.agentId || !credential.agentKind) return null;
  const caller: IsolatedCaller = { agentId: credential.agentId, agentKind: credential.agentKind };
  const job = deps.botJob ? deps.botJob(caller) : managedBotJobOfSession(caller.agentKind, caller.agentId);
  return job === null ? null : caller;
}

/** Its own job, the broker, its skills and tools, a suggestion for its notes (PAN-8189), its items (PAN-8190), the work of its chat (PAN-8191), its rules (PAN-8192), what it asks other bots (PAN-8198), the records of its specialist job (PAN-8199), and what its harness reports about its own turns. */
const MANAGED_BOT_CALLS = /^(?:GET \/api\/managed-bots\/(?:jobs\/[^/]+|abilities|abilities\/skill|specialist|items|items\/[^/]+|work|rules|rules\/[^/]+|handoffs|handoffs\/[^/]+)|POST \/api\/managed-bots\/(?:effects|suggestions|handoffs|handoffs\/[^/]+\/cancel|jobs\/[^/]+\/stop|items\/[^/]+\/(?:change|state)|rules\/[^/]+\/change|[^/]+\/(?:requests|items|rules|rules\/preview))|POST \/api\/hooks\/(?:turn-complete|user-prompt-submit|permission-event))$/;

function managedBotMayCall(caller: IsolatedCaller, method: string, lower: string): boolean {
  if (MANAGED_BOT_CALLS.test(`${method} ${lower}`)) return true;
  const session = caller.agentKind === 'agent' ? caller.agentId : `conv-${caller.agentId}`;
  return `${method} ${lower}` === `POST /api/agents/${encodeURIComponent(session).toLowerCase()}/heartbeat`;
}

/**
 * PAN-6231: drop each row's pending-question content when the caller is an isolated agent. The
 * conversation and agent lists stay readable (names, status, ids) but an isolated agent never reads
 * another conversation's pending-question text — the same content the pending-input and needs-you
 * feeds are fenced from. Three fields carry that text across the two list shapes: the AskUserQuestion
 * snapshot, the joined prompt string, and its reason. A row missing any of them is left as is.
 * Returns the rows unchanged when the caller is not isolated.
 */
export function stripPendingQuestionForIsolated<T>(rows: readonly T[], isolated: boolean): T[] {
  if (!isolated) return rows as T[];
  return rows.map((row) => {
    if (row === null || typeof row !== 'object') return row;
    const {
      pendingAskUserQuestion: _q, pendingQuestionPrompt: _p, pendingQuestionReason: _r, ...rest
    } = row as { pendingAskUserQuestion?: unknown; pendingQuestionPrompt?: unknown; pendingQuestionReason?: unknown };
    return rest as T;
  });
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

export interface LaunchChoiceDeps extends Pick<IsolatedFenceDeps, 'isolationEnabled' | 'botJob'> {
  harnessForModel(model: string): string;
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

const FENCED_SOCKETS: ReadonlySet<string> = new Set(['/ws/terminal', '/ws/forward', '/ws/browser-desktop-tunnel']);

/** Routes that start an unisolated conversation, or change operator-wide state. */
const FENCED_ROUTES: ReadonlySet<string> = new Set([
  'POST /api/conversations',
  'POST /api/workers',
  'POST /api/lanes',
  'POST /api/backend-restart-recovery/resume-all',
  'POST /api/backend-restart-recovery/dismiss',
  'POST /api/backend-restart-recovery/later',
  'POST /api/backend-restart-recovery/stop',
  'POST /api/network/resume-held',
  'POST /api/usage-limit-hold/resume-all',
  'POST /api/usage-limit-hold/stop',
  'POST /api/plan-usage/refresh',
  'POST /api/versions/self/update',
  'DELETE /api/versions/self/update',
  'POST /api/ui/open',
  'POST /api/notifications/pause', // PAN-6264: a machine-wide pause is operator-wide state
  'PUT /api/home-view', // PAN-8315: what every page of this Overdeck shows is the operator's choice
  'POST /api/start-account', // PAN-8316: where new messages go is the operator's choice
  'POST /api/machines/dev-servers/stop', // PAN-6047: a linked machine's operator stops a dev server here
  'POST /api/bot-tasks', // PAN-6363 D-4: a bot task is an outbound data channel
  'POST /api/trial/start', // PAN-8467: a trial starts and ends programs and deletes a folder
  'POST /api/trial/end',
  'POST /api/trial/keep',
  'POST /api/trial/delete',
  'POST /api/issue-homes', // PAN-7807: the home of a ticket decides where its work runs
]);

/**
 * Path prefixes whose writes change state every session reads (order books, shared skills), start
 * work on a chosen machine (the fleet and linked-machine work doors), or act on any held session
 * (the per-entry usage-limit hold writes, PAN-6057). Home's draft attachments (PAN-6034) only feed
 * `POST /api/conversations`, which is fenced, so their writes are fenced too. What the operator
 * stores for an epic (PAN-7138) is the operator's alone.
 */
const FENCED_WRITE_PREFIXES: readonly string[] = ['/api/orders', '/api/skills/', '/api/fleet/', '/api/machines/work/', '/api/usage-limit-hold/', '/api/conversation-drafts/', '/api/epics'];

const CONVERSATION_PREFIX = '/api/conversations/';
/** `/api/agents/<id>/…` messages and `/api/workers/<id>/stop`: the third segment names an agent. */
const AGENT_TARGET_PATH = /^\/api\/(?:agents\/[^/]+\/(?:message|tell|send-now)|workers\/[^/]+\/stop)$/;
/** `/api/agents/<id>/conversation[/…]`: a read of that agent's conversation and its tool bodies (PAN-6231). */
const AGENT_CONVERSATION_READ_PATH = /^\/api\/agents\/[^/]+\/conversation(?:\/.*)?$/;
/** `/api/lanes/<name>/stop`: the third segment names a lane conversation. */
const LANE_STOP_PATH = /^\/api\/lanes\/[^/]+\/stop$/;
/** `GET /api/lanes/<name>` (lane_status): a read of one lane, held to the caller's own lanes. */
const LANE_READ_PATH = /^\/api\/lanes\/[^/]+$/;
/** `/api/issues/<id>/members` (PAN-6944): a read held to the caller's own issue; the attach write is fenced. */
const ISSUE_MEMBERS_PATH = /^\/api\/issues\/[^/]+\/members\/?$/;
/** `PATCH /api/conversations/<name>/issue` (PAN-6985): linking widens an isolated conversation's
 * own-issue reach, so the write is fenced for every target, the caller itself included. */
const CONVERSATION_ISSUE_LINK_PATH = /^\/api\/conversations\/[^/]+\/issue\/?$/;
/** PAN-8317: the sign-in of a waiting conversation. Its answer can hold a one-time code. */
const CONVERSATION_SIGN_IN_PATH = /^\/api\/conversations\/[^/]+\/sign-in\/?$/;
/** PAN-8318, PAN-8319: opening a folder or the page of a thing puts a window on the operator's screen; its tab is the operator's too. */
const CONVERSATION_SCREEN_PATH = /^\/api\/conversations\/[^/]+\/(?:files\/open|result\/(?:tab|open))\/?$/;
/** PAN-8192: a rule starts agents later. Of the isolated agents, only the session of a managed bot writes one, and `managedBotMayCall` judges that before. */
const BOT_RULE_PATH = /^\/api\/managed-bots\/(?:rules\/[^/]+\/change|[^/]+\/rules(?:\/preview)?)\/?$/;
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
  '/api/needs-you/feeds',
  '/api/connection-breaks',
  '/api/push/history',
  '/api/agent-requests',
  '/api/to-approve', // PAN-7881: texts of other people that no agent may read before the owner approved them
  '/api/trial', // PAN-8467: names the conversations and files of the trial
  '/api/waiting-start', // PAN-8316: the text of a message that another conversation holds
  // PAN-6231: the domain-event SSE stream. It needs only read:events (every agent token has it) and
  // its catalog includes agent.output_received, so opening it would capture and stream every agent's
  // pane output. It is the SSE twin of the subscribeDomainEvents RPC method, fenced the same way.
  '/events/stream',
]);

/**
 * PAN-6231: the GET routes an isolated agent may read, by exact path (query stripped) or prefix.
 * Read is deny-by-default (see the GET branch below): a GET not here, and not its own conversation
 * or agent transcript, is refused — so a read route added later is closed to an isolated token until
 * it is listed here on purpose. The set is what an isolated agent's own tooling calls — its MCP
 * tools (the per-agent token is the MCP server's; every `request('GET', …)` in `src/lib/mcp` maps to
 * an entry here, a target-checked conversation/agent/lane route, or an intentionally-denied feed)
 * and its self namespace. `/api/self/` is owned by the self handler (`self-caller.ts` rejects any
 * other caller); `/api/browser/agent/` is the agent's own browser session; the rest return
 * non-conversation metadata (the conversation list, with other conversations' pending-question text
 * stripped in the route; plan usage; the machine list; the browser host and dev servers; the
 * skill-pack catalog; the order books). Lane reads are target-checked above, not listed here; a
 * tool whose every request is fenced carries `fencedForIsolated`, so an isolated token is never
 * offered it (PAN-6304).
 */
const ISOLATED_GET_ALLOWLIST_EXACT: ReadonlySet<string> = new Set([
  '/api/conversations',
  '/api/plan-usage',
  '/api/plan-usage/tightest',
  '/api/fleet/machines',
  '/api/browser/dev-servers',
  '/api/browser/status', // the browser host status (pan browser status); no cross-agent content
  '/api/questions', // PAN-7201: the route answers an agent token only with its own questions
  '/api/agent-directory/targets', // PAN-8207: who can be given work (list_agents); the service leaves the bots out for an isolated caller
  '/api/agent-directory/match', // PAN-8208: which of them would get the work (match_capability)
  '/api/skills/packs/available', // the skill-pack catalog (list_skill_packs); not conversation content
]);
// `/api/self/` is the agent's own namespace; `/api/browser/agent/` is its own browser session.
const ISOLATED_GET_ALLOWLIST_PREFIXES: readonly string[] = ['/api/self/', '/api/browser/agent/'];
// The exact order-book reads its order tools make (list, one book, backlog candidates, a book's
// preview brief): issue-sequencing planning data, not another conversation's messages. Spelled out
// rather than a prefix so a future GET under /api/orders/ is not auto-opened (PAN-6231).
const ORDER_GET_PATH = /^\/api\/orders(\/[^/]+(\/preview-brief)?)?$/;

// PAN-6698: the PR and CI state reads and waits (`pan pr wait`, `pan ci wait`, `wait_pull_request`,
// `wait_ci`). An agent waits on its own PR here instead of polling GitHub. The routes answer an
// isolated caller only for a registered project's repository. PAN-7309: `discussions` is the filtered
// text of an issue or pull request (`pan review discussion`).
const GITHUB_STATE_GET_PATH = /^\/api\/github\/(pull-requests\/(by-issue\/[^/]+|[^/]+\/[^/]+\/\d+(\/wait)?)|discussions\/[^/]+\/[^/]+\/\d+|ci\/[^/]+\/[^/]+(\/wait)?)$/;

// PAN-8214: the playbooks for its own issue, and the runs that it asked for itself. The service judges both by the token.
const PLAYBOOK_GET_PATH = /^\/api\/playbooks(\/runs(\/[^/]+(\/wait)?)?)?$/;

function isolatedGetAllowed(lower: string, lowerNoSlash: string): boolean {
  if (ISOLATED_GET_ALLOWLIST_EXACT.has(lower) || ISOLATED_GET_ALLOWLIST_EXACT.has(lowerNoSlash)) return true;
  if (ORDER_GET_PATH.test(lower) || GITHUB_STATE_GET_PATH.test(lower) || PLAYBOOK_GET_PATH.test(lower)) return true;
  return ISOLATED_GET_ALLOWLIST_PREFIXES.some((prefix) => lower === prefix.slice(0, -1) || lower.startsWith(prefix));
}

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
  if (managedBotCallerOf(credential, deps) !== null) return managedBotMayCall(caller, method, lower) ? null : ISOLATED_FENCED;
  // A trailing slash routes to the same handler, so an exact-match feed is fenced either spelling.
  const lowerNoSlash = lower.length > 1 && lower.endsWith('/') ? lower.slice(0, -1) : lower;
  if (FENCED_SOCKETS.has(lower)) return ISOLATED_FENCED;
  if (FENCED_ROUTES.has(`${method} ${lower}`) || FENCED_ROUTES.has(`${method} ${lowerNoSlash}`)) return ISOLATED_FENCED;
  // PAN-6231: the cross-conversation read feeds, whatever the method.
  if (FENCED_READ_FEEDS.has(lower) || FENCED_READ_FEEDS.has(lowerNoSlash)) return ISOLATED_FENCED;
  // PAN-8317: a sign-in is the operator's, also of the caller's own conversation and also to read.
  if (CONVERSATION_SIGN_IN_PATH.test(lower)) return ISOLATED_FENCED;
  // PAN-6985: linking a conversation to a ticket is fenced for every target, the caller included.
  if (method !== 'GET' && method !== 'HEAD' && CONVERSATION_ISSUE_LINK_PATH.test(lower)) return ISOLATED_FENCED;
  if (method !== 'GET' && method !== 'HEAD' && BOT_RULE_PATH.test(lower)) return ISOLATED_FENCED;
  // PAN-8318: fenced for every target, the caller included.
  if (method !== 'GET' && method !== 'HEAD' && CONVERSATION_SCREEN_PATH.test(lower)) return ISOLATED_FENCED;

  // PAN-6231: a read of a specific conversation is held to the caller's own targets, like a write
  // is, so it cannot read another conversation by any spelling the handlers resolve (a stored
  // name, a `conv-` pane name, a numeric row id, or a Claude session id). The segment is judged by
  // `isolatedTargetAllowed`, which is true only for the caller's own target conversation and false
  // for every other value, so an id or pane name that the handler would resolve to someone else's
  // transcript is refused here. A missing segment is the list (`GET /api/conversations`) and stays
  // open; the `archived`/`auto-settle-on-merge` metadata lists resolve to no target and are fenced
  // (an isolated agent does not need them). A write keeps its stricter rule below.
  if (lower.startsWith(CONVERSATION_PREFIX)) {
    const remainder = pathname.slice(CONVERSATION_PREFIX.length);
    const rawSegment = remainder.split('/', 1)[0] ?? '';
    const name = decodeSegment(rawSegment);
    if (method === 'GET' || method === 'HEAD') {
      // Nothing after the prefix is the list (`GET /api/conversations/`) and stays open. Anything
      // else must name a target the caller owns: a leading slash (`//name`, empty first segment) or
      // an undecodable segment (`name === null`) is refused, not waved through, so no malformed
      // spelling slips past the target check.
      if (remainder === '') return null;
      return name !== null && isolatedTargetAllowed(caller, name, deps) ? null : ISOLATED_FENCED;
    }
    return name !== null && isolatedTargetAllowed(caller, name, deps) ? null : ISOLATED_FENCED;
  }

  // PAN-6231: `/api/agents/<id>/conversation[/tool-body/…]` returns that agent's transcript.
  if (AGENT_CONVERSATION_READ_PATH.test(lower)) {
    const target = decodeSegment(pathname.split('/')[3] ?? '');
    return target !== null && isolatedTargetAllowed(caller, target, deps) ? null : ISOLATED_FENCED;
  }

  // PAN-6231: `GET /api/lanes/<name>` (lane_status) is held to the caller's own lanes, the same as
  // the lane stop below, so an agent reads a lane it started but not another conversation's lane.
  if (LANE_READ_PATH.test(lower)) {
    const target = decodeSegment(pathname.split('/')[3] ?? '');
    return target !== null && isolatedTargetAllowed(caller, target, deps) ? null : ISOLATED_FENCED;
  }

  // PAN-6944: an isolated agent reads the member projects of its own issue only and never attaches one.
  if (ISSUE_MEMBERS_PATH.test(lower)) {
    if (method !== 'GET' && method !== 'HEAD') return ISOLATED_FENCED;
    const target = decodeSegment(pathname.split('/')[3] ?? '');
    const own = caller.agentKind === 'agent' ? deps.agent(caller.agentId)?.issueId : deps.conversation(caller.agentId)?.issueId;
    return target !== null && same(own, target) ? null : ISOLATED_FENCED;
  }

  // PAN-6231: every other read is denied by default. An isolated agent may GET only the routes its
  // own tooling calls — listed in ISOLATED_GET_ALLOWLIST — so a read route added later is closed to
  // an isolated token until it is listed there on purpose, instead of leaking until someone notices.
  // Its own conversation and its own agent transcript are already allowed above by target.
  if (method === 'GET' || method === 'HEAD') {
    return isolatedGetAllowed(lower, lowerNoSlash) ? null : ISOLATED_FENCED;
  }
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
