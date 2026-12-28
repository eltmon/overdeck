/**
 * Sign-in requests (PAN-7797): an agent asks the operator to sign in on a tab of Overdeck's browser.
 *
 *   POST /api/browser/agent/sign-in           → 201, or 200 if pending  tell        request_sign_in, pan browser sign-in
 *   GET  /api/browser/agent/sign-in/:id/wait  → the status (≤ 50 s)     read:state  sign_in_wait
 *   POST /api/agent-requests/:id/sign-in      → { outcome }             a person    Done and Decline
 *   POST /api/agent-requests/:id/sign-in/open → { tabId? }              a person    the screen, when the tab is gone
 *
 * The first two go through `agentRoute`, so the access gate, the tab scope and the caller are those
 * of every browser tool; an agent whose browser is on another machine gets 501, because the paths
 * are not on the bridge's list. The other two take only a person's session (`isPersonCredential`): an
 * agent outside the sandbox can read the internal token, and must not end its own sign-in.
 *
 * No answer names more of the page than the agent gave itself (NFR-1): of the tab's address only
 * the origin is stored, and of `doneUrl` only its origin and path.
 */
import type { BrowserTabSnapshot } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { emitActivityEntry } from '../../../lib/activity-logger.js';
import { callerConversationName, type AgentBrowserCaller, type BrowserCaller } from '../../../lib/browser/agent-caller.js';
import { BrowserAgentError } from '../../../lib/browser/agent-refs.js';
import { ServerBrowser } from '../../../lib/browser/server-browser.js';
import { signInMessage } from '../../../lib/browser/sign-in/watch.js';
import { getConversationByName } from '../../../lib/overdeck/conversations.js';
import { jsonResponse } from '../http-helpers.js';
import { isPersonCredential } from '../person-credential.js';
import type { SelfCaller } from '../self-caller.js';
import { AGENT_REQUEST_PENDING_LIMIT, agentRequests, type AgentRequestView } from '../services/agent-requests.js';
import { watchedSignIn } from '../services/sign-ins.js';
import { agentErrorAnswer, agentRoute, type AgentAnswer, type AgentRuntime, type BrowserAgentRouteDeps, browserAgentRouteDeps, json, type Operation, runtimeFor } from './browser-agent.js';
import { type DashboardCredential, rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { parseWaitTimeoutMs } from './self-jobs.js';
import { hasControlCharacter } from './self-requests.js';

export const SIGN_IN_SITE_MAX_LENGTH = 60;
export const SIGN_IN_REASON_MAX_LENGTH = 200;
const DONE_URL_MAX_LENGTH = 2_048;

const UNKNOWN_SIGN_IN: AgentAnswer = {
  status: 404,
  body: { error: 'unknown_request', message: 'No such sign-in request of yours; it ended over an hour ago. Call request_sign_in again if you still need it.' },
};
const NO_PAGE: AgentAnswer = {
  status: 409,
  body: { error: 'bad_request', message: 'This tab shows no page. Open the sign-in page in it first, then call request_sign_in again.' },
};
const TOO_MANY: AgentAnswer = {
  status: 429,
  body: { error: 'too_many_requests', message: `You already have ${AGENT_REQUEST_PENDING_LIMIT} pending requests.` },
};
const PERSON_ONLY: AgentAnswer = { status: 403, body: { error: 'only a person signed in to Overdeck can answer a sign-in request', code: 'person-only' } };

const badRequest = (message: string) => new BrowserAgentError('bad_request', message);

function textField(value: unknown, name: string, max: number): string {
  const text = typeof value === 'string' && !hasControlCharacter(value) ? value.trim() : '';
  if (text.length < 1 || text.length > max) throw badRequest(`${name} must be 1 to ${max} characters with no control characters.`);
  return text;
}

/** An http(s) address without query, hash and credentials: those may carry codes. */
function doneAddress(value: unknown): string | null {
  if (value === undefined) return null;
  const url = typeof value === 'string' && value.length <= DONE_URL_MAX_LENGTH && URL.canParse(value) ? new URL(value) : null;
  if (!url || (url.protocol !== 'http:' && url.protocol !== 'https:')) throw badRequest('doneUrl must be an http or https address.');
  return `${url.origin}${url.pathname}`;
}

/** The origin of the page the tab shows, or null when it shows none (empty, unloaded, failed). */
function pageOrigin(snapshot: BrowserTabSnapshot): string | null {
  const { navStatus, lifecycle } = snapshot;
  if (lifecycle._tag !== 'Live' || navStatus._tag === 'Idle' || navStatus._tag === 'LoadFailed' || !URL.canParse(navStatus.url)) return null;
  const url = new URL(navStatus.url);
  return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : null;
}

function agentOnly(caller: BrowserCaller): AgentBrowserCaller {
  if (caller.kind !== 'agent') throw badRequest('Only an agent can ask for a sign-in; sign in on the tab yourself.');
  return caller;
}

/** The owner of the request: the same for an agent's token and for the header `pan browser` sends. */
export function signInOwner(
  caller: AgentBrowserCaller,
  lookup: (name: string) => { readonly tmuxSession: string } | null = getConversationByName,
): SelfCaller {
  const name = callerConversationName(caller);
  const issue = caller.scopes.find((scope) => scope.kind === 'issue');
  return {
    agentId: name ?? caller.agentId,
    agentKind: caller.agentKind,
    role: null,
    cwd: '',
    issueId: issue?.kind === 'issue' ? issue.issueId : null,
    tmuxSession: name === null ? null : (lookup(name)?.tmuxSession ?? null),
  };
}

const next = (requestId: string) => ({ tool: 'sign_in_wait', arguments: { requestId } });

function requestAnswer(view: AgentRequestView): Record<string, unknown> {
  const site = view.name ?? '';
  if (view.status === 'pending') {
    return {
      requestId: view.id,
      status: 'pending',
      message: `The operator sees a button for the sign-in to ${site}. Until it is over, the tab is closed to agents. You may end your turn: Overdeck sends you the result.`,
      next: next(view.id),
    };
  }
  const status = view.status as Parameters<typeof signInMessage>[0];
  const tabId = view.signIn?.tabId ?? '';
  return { requestId: view.id, status, tabId, message: signInMessage(status, site, tabId) };
}

const create: Operation = async ({ caller: anyCaller, runtime, body }) => {
  const caller = agentOnly(anyCaller);
  const input = (typeof body === 'object' && body !== null ? body : {}) as Record<string, unknown>;
  if (input.tabId !== undefined && typeof input.tabId !== 'string') throw badRequest('tabId must be a string.');
  const site = textField(input.site, 'site', SIGN_IN_SITE_MAX_LENGTH);
  const reason = textField(input.reason, 'reason', SIGN_IN_REASON_MAX_LENGTH);
  const doneUrl = doneAddress(input.doneUrl);

  const { snapshot, signIn } = await runtime.browser.resolveTarget(caller, input.tabId, { duringSignIn: true });
  const owner = signInOwner(caller);
  const { tabId } = snapshot;
  if (signIn) {
    const own = agentRequests.listPending().find((view) => view.signIn?.tabId === tabId && view.agentKind === owner.agentKind && view.agentId === owner.agentId);
    if (own) return json(requestAnswer(own));
    throw new BrowserAgentError('browser_sign_in_pending', 'A person is already signing in on this tab for another request. Open your own tab with browser_open.');
  }
  if (snapshot.agent && snapshot.agent.id !== caller.agentId) {
    throw new BrowserAgentError('browser_agent_mismatch', `${snapshot.agent.label} is driving this tab. Open your own tab with browser_open.`);
  }
  const startOrigin = pageOrigin(snapshot);
  if (startOrigin === null) return NO_PAGE;

  const created = agentRequests.createSignIn(owner, { site, reason, label: caller.label, tabId, startOrigin, doneUrl });
  if (!created.ok) return TOO_MANY;
  const watched = created.created ? watchedSignIn(created.request) : null;
  if (watched) await runtime.signIns.start(watched, (id) => runtime.sessions.release(caller, id));
  return json(requestAnswer(created.request), created.created ? 201 : 200);
};

const wait: Operation = async ({ caller: anyCaller, runtime, query, params }) => {
  const owner = signInOwner(agentOnly(anyCaller));
  const id = params['id'] ?? '';
  const timeout = parseWaitTimeoutMs(query.get('timeoutMs'));
  if (!timeout.ok) throw badRequest('timeoutMs must be an integer from 1 to 50000.');
  if (agentRequests.getForCaller(id, owner)?.kind !== 'sign-in') return UNKNOWN_SIGN_IN;
  const view = await agentRequests.wait(id, owner, timeout.value);
  if (!view) return UNKNOWN_SIGN_IN;
  if (view.status !== 'pending') runtime.signIns.collected(id);
  return json(requestAnswer(view));
};

const UNKNOWN_REQUEST: AgentAnswer = { status: 404, body: { error: 'no such request', code: 'unknown-request' } };
const WRONG_KIND: AgentAnswer = { status: 409, body: { error: 'request is not a sign-in request', code: 'wrong-kind' } };

/**
 * `POST /api/agent-requests/:id/sign-in/open`: the tab to sign in on, opened again when it is gone.
 * A request that has ended answers its status without a tab.
 */
export async function handleSignInOpen(
  credential: DashboardCredential | null,
  id: string,
  signIns: () => Pick<AgentRuntime['signIns'], 'tabFor'>,
): Promise<AgentAnswer> {
  if (!isPersonCredential(credential)) return PERSON_ONLY;
  const held = agentRequests.getForAnswer(id)?.view;
  if (!held) return UNKNOWN_REQUEST;
  if (held.kind !== 'sign-in') return WRONG_KIND;
  try {
    const tabId = held.status === 'pending' ? await signIns().tabFor(id) : null;
    const status = agentRequests.getForAnswer(id)?.view.status ?? 'expired';
    return json({ requestId: id, status, ...(tabId === null ? {} : { tabId }) });
  } catch (error) {
    const { status, body } = agentErrorAnswer(error);
    const { error: code, message } = body as { error: string; message?: string };
    return { status, body: { error: message ?? code, code } };
  }
}

/** `POST /api/agent-requests/:id/sign-in` with `{ outcome: 'done' | 'declined' }`. */
export async function handleSignInAnswer(
  credential: DashboardCredential | null,
  id: string,
  bodyText: string,
  signIns: () => Pick<AgentRuntime['signIns'], 'end'>,
): Promise<AgentAnswer> {
  if (!isPersonCredential(credential)) return PERSON_ONLY;
  let outcome: unknown;
  try {
    outcome = (JSON.parse(bodyText) as { outcome?: unknown } | null)?.outcome;
  } catch {
    // Answered below, like any other wrong body.
  }
  if (outcome !== 'done' && outcome !== 'declined') return { status: 400, body: { error: "outcome must be 'done' or 'declined'", code: 'bad-outcome' } };
  const held = agentRequests.getForAnswer(id)?.view;
  if (!held) return UNKNOWN_REQUEST;
  if (held.kind !== 'sign-in') return WRONG_KIND;
  if (held.status === 'pending') await signIns().end(id, outcome);
  const status = agentRequests.getForAnswer(id)?.view.status ?? 'expired';
  if (held.status !== 'pending' || status !== outcome) return { status: 409, body: { error: `request is ${status}`, code: 'not-pending', status } };
  emitActivityEntry({
    source: 'dashboard', level: 'info', audience: outcome === 'done' ? 'feed' : 'diagnostic',
    message: `Sign-in to ${held.name ?? ''} ${outcome} for ${held.label}`,
  });
  return json({ requestId: id, status });
}

export function makeBrowserAgentSignInRouteLayer(
  deps: BrowserAgentRouteDeps = browserAgentRouteDeps,
  personCredential: (request: HttpServerRequest.HttpServerRequest) => DashboardCredential | null = resolveRequestCredential,
) {
  type Handle = (credential: DashboardCredential | null, id: string, bodyText: string, signIns: () => AgentRuntime['signIns']) => Promise<AgentAnswer>;
  const personRoute = (path: '/api/agent-requests/:id/sign-in' | '/api/agent-requests/:id/sign-in/open', handle: Handle) => HttpRouter.add(
    'POST',
    path,
    httpHandler(
      Effect.gen(function* () {
        const request = yield* HttpServerRequest.HttpServerRequest;
        const rejection = rejectUnsafeDashboardMutationRequest(request);
        if (rejection) return HttpServerResponse.setHeader(rejection, 'Cache-Control', 'no-store');
        const service = yield* ServerBrowser;
        const params = yield* HttpRouter.params;
        const bodyText = yield* request.text;
        const answer = yield* Effect.promise(() =>
          handle(personCredential(request), params['id'] ?? '', bodyText, () => runtimeFor(service, deps).signIns));
        return HttpServerResponse.setHeader(jsonResponse(answer.body, { status: answer.status }), 'Cache-Control', 'no-store');
      }),
    ),
  );
  return Layer.mergeAll(
    agentRoute('POST', '/api/browser/agent/sign-in', create, deps),
    agentRoute('GET', '/api/browser/agent/sign-in/:id/wait', wait, deps),
    personRoute('/api/agent-requests/:id/sign-in', handleSignInAnswer),
    personRoute('/api/agent-requests/:id/sign-in/open', (credential, id, _body, signIns) => handleSignInOpen(credential, id, signIns)),
  );
}

export const browserAgentSignInRouteLayer = makeBrowserAgentSignInRouteLayer();
