/**
 * The agent fence on the owner machine (PAN-4650 D-4650-7, widened by PAN-4651 D-4651-2,
 * closed by default in PAN-6231).
 *
 * A `machine` credential whose actor is an agent reads here. Every request that
 * is not `GET` or `HEAD` is refused unless it is one of the doors below, and
 * `/ws/terminal` and `/ws/forward` are refused outright.
 *
 * Doors whose handler judges the caller itself (`OPEN_ROUTES`, `OPEN_PATTERNS`):
 * - the work doors `POST /api/machines/work/conversations`, `/workers`,
 *   `/issues/:id/start` and `/lanes`, which stamp the asking machine on what they
 *   create, and `POST /api/machines/work/lanes/:name/reap`, which checks that stamp;
 * - `POST /api/workers/:id/stop`: the stop route checks the worker's `worker.json`
 *   provenance, which is an async read;
 * - `DELETE /api/machines/self`: a linked machine revokes its own token;
 * - `POST` and `DELETE /api/versions/self/update`: the handler answers every
 *   non-operator actor `fleet-update-forbidden`, which Update all reads.
 *
 * Doors judged here by provenance (`started_by_environment_id` is the credential's
 * own environment): a write under `/api/conversations/<name>`, a message to that
 * conversation as `POST /api/agents/conv-<name>/(message|tell|send-now)`, and
 * `POST /api/lanes/<ref>/stop`, judged on the one name the route stops: `<ref>`
 * with one leading `conv-` removed (`laneNameOfRef`, PAN-6258).
 *
 * So bare creates (`POST /api/conversations`, `/api/workers`, `/api/lanes`),
 * `POST /api/machines/work/projects` (operator only), `POST /api/lanes/<name>/reap`
 * (PAN-4638 FR-11: the owner's lane reap door checks provenance instead) and every
 * other write a machine token's scopes reach stay refused. A new route is refused
 * until it is added here and classified in `link-fence.test.ts`.
 *
 * `PATCH /api/conversations/<name>/issue` (PAN-6985: linking a conversation to an issue) is
 * refused for an agent actor outright, before the provenance check, even for a conversation its
 * own machine started — linking is operator only. So is `POST /api/conversations/<name>/read-state`
 * (PAN-7135): only a person reads, and an agent's report must not clear the operator's unread mark.
 * So is `POST /api/conversations/<name>/files/open` (PAN-8318): it puts a window on the screen; and the
 * writes on `/result` (PAN-8319), which show the page of a thing to the person.
 * `/api/trial` (PAN-8467) is refused for a read too: it names what the person made in a trial.
 * `/api/conversations/<name>/sign-in` (PAN-8317) is refused for every method, `GET` included: whoever
 * reads its one-time code could sign this machine in to an account of their own.
 *
 * Operator actors and every other credential pass. The remote request gate and the
 * upgrade handlers call it right after the credential resolves, so it stays
 * synchronous: the provenance lookup is a synchronous `overdeck.db` read.
 */
import { laneNameOfRef } from '../../lib/lanes/lane-ref.js';
import { conversationStartedBy } from '../../lib/overdeck/conversation-provenance.js';
import type { DashboardCredential } from './routes/dashboard-auth.js';

export const AGENT_FENCED = 'agent-fenced';
export const AGENT_FENCED_MESSAGE = 'An agent on a linked machine can only read this machine and work with what its own machine started here';

export interface LinkActorFenceDeps {
  /** The environment id that started a conversation through a work door; null when it started here or is unknown. */
  conversationStartedBy(name: string): string | null;
}

const DEFAULT_DEPS: LinkActorFenceDeps = { conversationStartedBy };

const FENCED_SOCKETS: ReadonlySet<string> = new Set(['/ws/terminal', '/ws/forward', '/ws/browser-tunnel', '/ws/browser-bridge', '/ws/browser-desktop-tunnel']);

/** `METHOD path` pairs open to an agent actor: each handler judges the caller itself (see the module header). */
const OPEN_ROUTES: ReadonlySet<string> = new Set([
  'POST /api/machines/work/conversations',
  'POST /api/machines/work/workers',
  'POST /api/machines/work/lanes',
  'DELETE /api/machines/self',
  'POST /api/versions/self/update',
  'DELETE /api/versions/self/update',
]);

/** The open doors that carry a name; one segment per name, as the router matches. */
const OPEN_PATTERNS: readonly RegExp[] = [
  /^POST \/api\/machines\/work\/issues\/[^/]+\/start$/,
  /^POST \/api\/machines\/work\/lanes\/[^/]+\/reap$/,
  /^POST \/api\/workers\/[^/]+\/stop$/,
];

const CONVERSATION_PREFIX = '/api/conversations/';

/** PAN-4638: home's lane stop, a conversation write judged by the lane's provenance. */
const LANE_STOP_PATH = /^\/api\/lanes\/([^/]+)\/stop$/;

/** A message to an agent; `conv-<name>` as the agent names a conversation (PAN-6231). */
const AGENT_MESSAGE_PATH = /^\/api\/agents\/[^/]+\/(?:message|tell|send-now)$/;
const CONVERSATION_AGENT_PREFIX = 'conv-';

/** Operator only, refused for a linked machine's agent actor even for a conversation it started:
 * linking to an issue (`…/issue`, PAN-6985), the unread mark (`…/read-state`, PAN-7135) and opening a
 * folder (`…/files/open`, PAN-8318) or the page of a thing on the screen (`…/result/…`, PAN-8319). */
const CONVERSATION_OPERATOR_ONLY_PATH = /^\/api\/conversations\/[^/]+\/(?:issue|read-state|files\/open|result\/(?:tab|open))\/?$/;

/** PAN-8317: the sign-in of a waiting conversation, refused also for a read: it can hold a one-time code. */
const CONVERSATION_SIGN_IN_PATH = /^\/api\/conversations\/[^/]+\/sign-in\/?$/;

/** PAN-8467: the trial of the first day belongs to the person at the computer. */
const TRIAL_PATH = /^\/api\/trial(?:\/.*)?$/;

/** `'/api/lanes/<ref>/stop'` → the one name the route acts on (`laneNameOfRef`, PAN-6258); null otherwise. */
function laneStopNameOf(pathname: string): string | null {
  if (!LANE_STOP_PATH.test(pathname.toLowerCase())) return null;
  // The route's param keeps its case, so the name comes from the path as sent.
  const ref = pathname.split('/')[3];
  return ref ? laneNameOfRef(ref) : null;
}

/** `'/api/conversations/<name>[/…]'` → `<name>` in the case sent; null for any other path. */
function conversationNameOf(pathname: string): string | null {
  if (!pathname.toLowerCase().startsWith(CONVERSATION_PREFIX)) return null;
  const name = pathname.slice(CONVERSATION_PREFIX.length).split('/', 1)[0] ?? '';
  return name === '' ? null : name;
}

/**
 * `'/api/agents/conv-<name>/(message|tell|send-now)'` → `<name>`, the one conversation whose
 * session the route writes to; null for any other path and for an agent that is not a conversation.
 */
function messagedConversationOf(pathname: string): string | null {
  if (!AGENT_MESSAGE_PATH.test(pathname.toLowerCase())) return null;
  // The route's param keeps its case, so the id comes from the path as sent.
  const id = pathname.split('/')[3] ?? '';
  if (!id.startsWith(CONVERSATION_AGENT_PREFIX)) return null;
  const name = id.slice(CONVERSATION_AGENT_PREFIX.length);
  return name === '' ? null : name;
}

function startedByCaller(name: string, environmentId: string, deps: LinkActorFenceDeps): boolean {
  try {
    return deps.conversationStartedBy(name) === environmentId;
  } catch {
    return false;
  }
}

/**
 * `'agent-fenced'` when this request must be refused, else null. `pathname` is the
 * gate's path in the case the client sent (`gatePathnameCased`): fixed segments
 * compare case-insensitively, as the router matches them, and a conversation or
 * lane name is looked up as the handler receives it (PAN-5747).
 */
export function linkActorFence(
  credential: DashboardCredential | null,
  method: string,
  pathname: string,
  deps: LinkActorFenceDeps = DEFAULT_DEPS,
): typeof AGENT_FENCED | null {
  if (credential?.kind !== 'machine' || credential.actor === 'operator') return null;
  const lower = pathname.toLowerCase();
  if (FENCED_SOCKETS.has(lower)) return AGENT_FENCED;
  if (CONVERSATION_SIGN_IN_PATH.test(lower) || TRIAL_PATH.test(lower)) return AGENT_FENCED;
  if (method === 'GET' || method === 'HEAD') return null;
  const surface = `${method} ${lower}`;
  if (OPEN_ROUTES.has(surface) || OPEN_PATTERNS.some((pattern) => pattern.test(surface))) return null;
  if (CONVERSATION_OPERATOR_ONLY_PATH.test(lower)) return AGENT_FENCED;
  const ownWork = (name: string): boolean => startedByCaller(name, credential.environmentId, deps);
  if (method === 'POST') {
    const laneStop = laneStopNameOf(pathname);
    if (laneStop !== null) return ownWork(laneStop) ? null : AGENT_FENCED;
    const messaged = messagedConversationOf(pathname);
    if (messaged !== null) return ownWork(messaged) ? null : AGENT_FENCED;
  }
  const name = conversationNameOf(pathname);
  return name !== null && ownWork(name) ? null : AGENT_FENCED;
}
