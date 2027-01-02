/**
 * The fence for a linked machine or a connected app of somebody else (PAN-7886).
 *
 * The owner says whose a peer is (`services/peer-owners.ts`). One that is the owner's own or not known passes here as if
 * this file did not exist. A foreign one reads what its scopes allow; each other request is, in this order:
 * - refused, for every method, on the sign-in of a conversation (it can hold a one-time code) and on "To approve";
 * - open: what a peer does with itself, the report of a task that the owner's agent gave a bot, and for a machine the
 *   bots that the owner shared with it, which ask for a live grant at each request;
 * - held: a row of `HELD_ROUTES`. The gate never passes it to its route. It hands it to the handler that the door of
 *   "To approve" registered, which runs it after the yes;
 * - refused. So a new route is refused until it is listed here and in `foreign-peer-fence.test.ts`.
 *
 * The remote request gate calls this last, where the scopes of the credential satisfy the route. It is synchronous: one
 * read of `overdeck.db`. When that read throws, the request does not pass.
 */
import type { AccessTokenScope } from '../../lib/access-tokens.js';
import type { DashboardCredential } from './routes/dashboard-auth.js';
import { foreignPeerOf } from './services/peer-owners.js';

export const FOREIGN_PEER_FENCED = 'foreign-peer-fenced';
export const FOREIGN_PEER_FENCED_MESSAGE =
  'This machine or app belongs to somebody else. It can read here, and it can send messages, answers and starts that wait for the owner. This request is neither.';

export type HeldAct = 'message' | 'answer' | 'conversation' | 'worker' | 'issue-start' | 'lane';
type PeerKind = 'machine' | 'app';

interface HeldRoute {
  readonly act: HeldAct;
  /** As in `route-scopes.ts`; `:param` is the target. */
  readonly path: string;
  readonly from: readonly PeerKind[];
}

/** All of them are `POST`. */
export const HELD_ROUTES = [
  { act: 'message', path: '/api/conversations/:name/message', from: ['machine', 'app'] },
  { act: 'message', path: '/api/agents/:id/message', from: ['machine', 'app'] },
  { act: 'message', path: '/api/agents/:id/tell', from: ['machine', 'app'] },
  { act: 'answer', path: '/api/agents/:id/answer-question', from: ['machine', 'app'] },
  { act: 'conversation', path: '/api/machines/work/conversations', from: ['machine'] },
  { act: 'conversation', path: '/api/fleet/conversations', from: ['app'] },
  { act: 'conversation', path: '/api/conversations', from: ['app'] },
  { act: 'worker', path: '/api/machines/work/workers', from: ['machine'] },
  { act: 'worker', path: '/api/fleet/workers', from: ['app'] },
  { act: 'worker', path: '/api/workers', from: ['app'] },
  { act: 'issue-start', path: '/api/machines/work/issues/:id/start', from: ['machine'] },
  { act: 'issue-start', path: '/api/fleet/issues/:id/start', from: ['app'] },
  { act: 'lane', path: '/api/machines/work/lanes', from: ['machine'] },
  { act: 'lane', path: '/api/lanes', from: ['app'] },
] as const satisfies readonly HeldRoute[];

export interface HeldRequest {
  readonly act: HeldAct;
  readonly peer: string;
  readonly credential: DashboardCredential;
  /** The row of `HELD_ROUTES` that fits, so the request cannot come under another spelling. */
  readonly path: (typeof HELD_ROUTES)[number]['path'];
  /** The name or id in the path, decoded and in the case that was sent. */
  readonly target: string | null;
}

/** `METHOD path` in lower case, open to each foreign peer. */
const OPEN = [
  /^DELETE \/api\/(?:machines|connectors)\/self$/,
  /^POST \/api\/bot-tasks\/[^/]+\/(?:claim|report)$/,
];

/** D-11: the owner invited the person of this machine to the bot by name. */
const OPEN_TO_A_MACHINE = [
  /^POST \/api\/machines\/work\/bot-handoffs(?:\/check|\/[^/]+\/(?:cancel|delete))?$/,
  /^POST \/api\/machines\/work\/bot-turns\/(?:stop|delete)$/,
  /^POST \/api\/managed-bots\/(?:invites\/accept|[^/]+\/shared|rooms\/[^/]+\/(?:posts|files|stop|delete))$/,
];

const CLOSED = /^\/api\/(?:conversations\/[^/]+\/sign-in|to-approve(?:\/.*)?)$/;

/** The target when the path fits the row, `undefined` when it does not. Names keep the case that was sent. */
function targetIn(pattern: string, segments: readonly string[]): string | null | undefined {
  const expected = pattern.split('/');
  if (expected.length !== segments.length) return undefined;
  let target: string | null = null;
  for (const [index, segment] of expected.entries()) {
    const sent = segments[index]!;
    if (segment.startsWith(':')) target = sent;
    else if (segment !== sent.toLowerCase()) return undefined;
  }
  return target;
}

/** Null lets the request pass as today. `casedPath` is `gatePathnameCased`, `requiredScope` what the route needs. */
export function foreignPeerDecision(
  credential: DashboardCredential | null,
  method: string,
  casedPath: string,
  requiredScope: AccessTokenScope,
): 'refuse' | HeldRequest | null {
  const peer = foreignPeerOf(credential);
  if (peer === null || credential === null) return null;
  const sentPath = casedPath.replace(/\/$/, '');
  const path = sentPath.toLowerCase();
  if (CLOSED.test(path)) return 'refuse';
  if (method === 'GET' || method === 'HEAD') return requiredScope.startsWith('read:') ? null : 'refuse';
  const kind: PeerKind = credential.kind === 'machine' ? 'machine' : 'app';
  const surface = `${method} ${path}`;
  if ([...OPEN, ...(kind === 'machine' ? OPEN_TO_A_MACHINE : [])].some((pattern) => pattern.test(surface))) return null;
  if (method !== 'POST') return 'refuse';
  const segments = sentPath.split('/');
  for (const row of HELD_ROUTES as readonly (HeldRoute & Pick<HeldRequest, 'path'>)[]) {
    const target = targetIn(row.path, segments);
    if (target === undefined || !row.from.includes(kind)) continue;
    // `@<machine>` names a conversation on a third machine.
    return target === '' || target?.startsWith('@') ? 'refuse' : { act: row.act, peer, credential, path: row.path, target };
  }
  return 'refuse';
}

export type HeldRequestHandler = (request: HeldRequest, body: Record<string, unknown>) => Promise<{ status: number; body: unknown }>;

let handler: HeldRequestHandler | null = null;

/** The door of "To approve" sets it. It lives here so that the gate imports neither that door nor a route. */
export function setHeldRequestHandler(next: HeldRequestHandler | null): void {
  handler = next;
}

export function heldRequestHandler(): HeldRequestHandler | null {
  return handler;
}
