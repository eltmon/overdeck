/**
 * Browser host routes (PAN-6037, P1 of the browser epic PAN-6035, PRD §5.10).
 *
 * Thin routes over the `ServerBrowser` service (src/lib/browser/server-browser.ts). They fail
 * closed (D-8): `GET /api/browser/status` needs `read:state` and reveals no URLs; every other
 * route has an explicit `admin` row in route-scopes.ts until P6 adds agent browser access.
 * Every mutation calls the dashboard mutation guard first.
 *
 *   GET    /api/browser/status                  BrowserHostStatus
 *   GET    /api/browser/tabs                    ?conversation=<name> | ?issue=<id> | ?floating=1 | ?floatingGroup=<id>, &hidden=1
 *   POST   /api/browser/tabs                    { owner, url?, hidden?, force?, profileId?, render?: 'server' } → 201 snapshot
 *   GET    /api/browser/tabs/:tabId             snapshot (counts as a view)
 *   DELETE /api/browser/tabs/:tabId             204
 *   POST   /api/browser/tabs/:tabId/navigate    { url, force? }
 *   POST   /api/browser/tabs/:tabId/reload      { ignoreCache?, force? }
 *   POST   /api/browser/tabs/:tabId/history     { delta: -1 | 1 }
 *   POST   /api/browser/tabs/:tabId/load        { force? }
 *   POST   /api/browser/tabs/:tabId/render      { render: 'server' | 'desktop' } → 201 snapshot (PAN-6050 FR-6;
 *                                                 400 same_render, 409 desktop_unavailable)
 *   POST   /api/browser/engine/install          {} → 202 { engineReady: false, install } (job started or
 *                                                 running), 200 { engineReady: true, install }, 409
 *                                                 engine_not_installable (PAN-6336; admin only)
 *
 * An engine that cannot start answers 503 { error: 'browser_unavailable', reason, message,
 * fixCommand, libraries? }.
 */
import { LOCAL_BROWSER_EXECUTION_HOST, type BrowserExecutionHost, type BrowserTabOwner } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import {
  BrowserCertificateTrustUnavailableError,
  BrowserExecutionHostError,
  BrowserInvalidUrlError,
  BrowserNoHistoryError,
  BrowserOwnerNotFoundError,
  BrowserProfileNotFoundError,
  BrowserRenderError,
  BrowserRequestNotPendingError,
  BrowserTabLimitError,
  BrowserTabNotFoundError,
  BrowserUnavailableError,
  ServerBrowser,
  type ServerBrowserError,
} from '../../../lib/browser/server-browser.js';
import { parseExecutionHostInput, resolveExecutionHost } from '../../../lib/browser/execution-host.js';
import { sharedEngineInstaller, type BrowserEngineInstaller } from '../../../lib/browser/engine-installer.js';
import { resolveProfileForOwner } from '../../../lib/browser/profile-resolution.js';
import { executionHostDeps } from '../../../lib/browser/server-browser-deps.js';
import { jsonResponse } from '../http-helpers.js';
import { resolveDocumentInput } from './browser-documents.js';
import { rejectUnsafeDashboardMutationRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

export type Body = Record<string, unknown>;

const readJsonBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const text = yield* request.text;
  try {
    const parsed: unknown = text ? JSON.parse(text) : {};
    return (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? parsed : {}) as Body;
  } catch {
    return {} as Body;
  }
});

export const tabIdParam = Effect.map(HttpRouter.params, (params) => params['tabId'] ?? '');

export const badRequest = (message: string) => jsonResponse({ error: 'bad_request', message }, { status: 400 });

/** A host error's HTTP status and JSON body (PAN-6047: the browser bridge sends them as data). */
export function browserErrorAnswer(error: ServerBrowserError): { readonly status: number; readonly body: Record<string, unknown> } {
  if (error instanceof BrowserTabNotFoundError) return { status: 404, body: { error: 'tab_not_found', tabId: error.tabId } };
  if (error instanceof BrowserInvalidUrlError) {
    return { status: 400, body: { error: 'invalid_url', reason: error.reason, message: error.message } };
  }
  if (error instanceof BrowserOwnerNotFoundError) {
    return error.reason === 'invalid'
      ? { status: 400, body: { error: 'invalid_owner', message: error.message } }
      : { status: 404, body: { error: 'owner_not_found', message: error.message } };
  }
  if (error instanceof BrowserTabLimitError) {
    return { status: 409, body: { error: 'tab_limit_reached', maxTabs: error.maxTabs, message: error.message } };
  }
  if (error instanceof BrowserNoHistoryError) return { status: 409, body: { error: 'no_history', message: error.message } };
  // PAN-6044
  if (error instanceof BrowserProfileNotFoundError) {
    return { status: 404, body: { error: 'profile_not_found', profileId: error.profileId, message: error.message } };
  }
  if (error instanceof BrowserRequestNotPendingError) {
    return { status: 409, body: { error: 'request_not_pending', message: error.message } };
  }
  if (error instanceof BrowserCertificateTrustUnavailableError) {
    return { status: 409, body: { error: 'certificate_trust_unavailable', message: error.message } };
  }
  // PAN-6047
  if (error instanceof BrowserExecutionHostError) {
    const status =
      error.reason === 'machine_not_found' ? 404 : error.reason === 'machine_access_insufficient' || error.reason === 'execution_host_gone' ? 409 : 400;
    return { status, body: { error: error.reason, message: error.message } };
  }
  // PAN-6050
  if (error instanceof BrowserRenderError) {
    return { status: error.reason === 'same_render' ? 400 : 409, body: { error: error.reason, message: error.message } };
  }
  if (error instanceof BrowserUnavailableError) {
    return {
      status: 503,
      body: {
        error: 'browser_unavailable',
        reason: error.reason,
        message: error.message,
        fixCommand: error.fixCommand,
        ...(error.libraries === undefined ? {} : { libraries: error.libraries }),
      },
    };
  }
  return { status: 500, body: { error: 'browser_operation_failed', message: error.message } };
}

/** Maps a host error to its HTTP answer. */
export function browserErrorResponse(error: ServerBrowserError) {
  const { status, body } = browserErrorAnswer(error);
  return jsonResponse(body, { status });
}

/** Runs a host operation and answers with its JSON, or the error's HTTP answer. */
const answer = <A, R>(effect: Effect.Effect<A, ServerBrowserError, R>, status = 200) =>
  effect.pipe(
    Effect.map((value) => jsonResponse(value, { status })),
    Effect.catch((error: ServerBrowserError) => Effect.succeed(browserErrorResponse(error))),
  );

/** `{ kind: 'conversation', name }`, `{ kind: 'issue', issueId }` or `{ kind: 'floating', group? }`. */
export function parseOwner(value: unknown): BrowserTabOwner | null {
  if (typeof value !== 'object' || value === null) return null;
  const owner = value as Record<string, unknown>;
  if (owner.kind === 'floating') {
    // PAN-6039 D-18: a floating pane's tab group, 1–128 characters.
    if (owner.group === undefined) return { kind: 'floating' };
    return typeof owner.group === 'string' && owner.group.length >= 1 && owner.group.length <= 128
      ? { kind: 'floating', group: owner.group }
      : null;
  }
  if (owner.kind === 'conversation' && typeof owner.name === 'string' && owner.name !== '') {
    return { kind: 'conversation', name: owner.name };
  }
  if (owner.kind === 'issue' && typeof owner.issueId === 'string' && owner.issueId !== '') {
    return { kind: 'issue', issueId: owner.issueId };
  }
  return null;
}

const optionalBoolean = (body: Body, key: string): boolean | undefined | null => {
  const value = body[key];
  if (value === undefined) return undefined;
  return typeof value === 'boolean' ? value : null;
};

/** Mutation guard first, then the body. */
export const guardedBody = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const rejection = rejectUnsafeDashboardMutationRequest(request);
  if (rejection) return { rejection, body: {} as Body };
  return { rejection: null, body: yield* readJsonBody };
});

const getStatusRoute = HttpRouter.add(
  'GET',
  '/api/browser/status',
  httpHandler(Effect.gen(function* () {
    const browser = yield* ServerBrowser;
    return jsonResponse(yield* browser.status);
  })),
);

let engineInstaller: () => Pick<BrowserEngineInstaller, 'request'> = sharedEngineInstaller;

/** Test seam: the installer the install route asks (PAN-6336). */
export function _setBrowserEngineInstallerForTests(installer: Pick<BrowserEngineInstaller, 'request'> | null): void {
  engineInstaller = installer === null ? sharedEngineInstaller : () => installer;
}

/** PAN-6336 FR-5: the operator's Install browser engine button. */
const installEngineRoute = HttpRouter.add(
  'POST',
  '/api/browser/engine/install',
  httpHandler(Effect.gen(function* () {
    const { rejection } = yield* guardedBody;
    if (rejection) return rejection;
    const answer = yield* Effect.promise(() => engineInstaller().request());
    return jsonResponse(answer.body, { status: answer.status });
  })),
);

type DefaultHostResolver = (owner: BrowserTabOwner) => Promise<BrowserExecutionHost>;

const resolveDefaultHost: DefaultHostResolver = async (owner) =>
  resolveExecutionHost(owner, await resolveProfileForOwner(owner), executionHostDeps);

let defaultHostResolver: DefaultHostResolver = resolveDefaultHost;

/** Test seam: the owner default the tab list reports (PAN-6047). */
export function _setDefaultExecutionHostResolverForTests(resolver: DefaultHostResolver | null): void {
  defaultHostResolver = resolver ?? resolveDefaultHost;
}

const listTabsRoute = HttpRouter.add(
  'GET',
  '/api/browser/tabs',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = new URL(request.url, 'http://localhost').searchParams;
    const owners: BrowserTabOwner[] = [];
    const conversation = query.get('conversation');
    const issue = query.get('issue');
    if (conversation) owners.push({ kind: 'conversation', name: conversation });
    if (issue) owners.push({ kind: 'issue', issueId: issue.toUpperCase() });
    const floatingGroup = query.get('floatingGroup');
    if (floatingGroup !== null) {
      if (floatingGroup === '' || floatingGroup.length > 128) return badRequest('floatingGroup must be 1–128 characters.');
      owners.push({ kind: 'floating', group: floatingGroup });
    }
    const anyFloating = query.get('floating') === '1';
    if (owners.length + (anyFloating ? 1 : 0) > 1) {
      return badRequest('Filter by one owner: conversation, issue, floating or floatingGroup.');
    }
    const hidden = query.get('hidden');
    if (hidden !== null && hidden !== '1' && hidden !== '0') return badRequest('hidden must be 1 or 0.');
    const browser = yield* ServerBrowser;
    const listed = yield* browser.listTabs({
      ...(owners[0] === undefined ? {} : { owner: owners[0] }),
      ...(anyFloating ? { anyFloating: true } : {}),
      includeHidden: hidden === '1',
    });
    // PAN-6047 (§5.10 egress chip): the owner's default execution host, for an issue or conversation filter.
    const owner = owners[0];
    if (owner === undefined || owner.kind === 'floating') return jsonResponse(listed);
    const defaultExecutionHost = yield* Effect.promise(() => defaultHostResolver(owner).catch(() => LOCAL_BROWSER_EXECUTION_HOST));
    return jsonResponse({ ...listed, defaultExecutionHost });
  })),
);

const openTabRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    // PAN-6051 D-1: which machine a tab browses through stays the desktop operator's choice (PAN-6047 D-12).
    if (body.executionHost !== undefined && resolveRequestCredential(yield* HttpServerRequest.HttpServerRequest)?.kind === 'phone') {
      return jsonResponse({ error: 'phone_execution_host', message: 'Choose the machine a tab browses through from the desktop.' }, { status: 403 });
    }
    const owner = parseOwner(body.owner);
    if (!owner) {
      return badRequest("owner must be { kind: 'conversation', name }, { kind: 'issue', issueId } or { kind: 'floating', group? }.");
    }
    if (body.url !== undefined && typeof body.url !== 'string') return badRequest('url must be a string.');
    // PAN-6052: a `document` or a `file:` URL opens a local document through a fresh grant URL.
    const resolved = yield* Effect.promise(() => resolveDocumentInput(body));
    if ('response' in resolved) return resolved.response;
    const hidden = optionalBoolean(body, 'hidden');
    const force = optionalBoolean(body, 'force');
    if (hidden === null || force === null) return badRequest('hidden and force must be true or false.');
    if (body.profileId !== undefined && (typeof body.profileId !== 'string' || body.profileId === '')) {
      return badRequest('profileId must be a profile id.');
    }
    // PAN-6047 D-12: only kind and environmentId are read; the label comes from the link store.
    const executionHost = body.executionHost === undefined ? undefined : parseExecutionHostInput(body.executionHost);
    if (executionHost === null) return badRequest("executionHost must be { kind: 'local' } or { kind: 'linked', environmentId }.");
    // PAN-6050 D-2 rule 5: only a streamed tab can be asked for; the host decides native render.
    if (body.render !== undefined && body.render !== 'server') return badRequest("render must be 'server'.");
    const browser = yield* ServerBrowser;
    return yield* answer(
      browser.openTab({
        owner,
        ...(body.render === 'server' ? { render: 'server' as const } : {}),
        ...(typeof body.profileId === 'string' ? { profileId: body.profileId } : {}),
        ...(executionHost === undefined ? {} : { executionHost }),
        ...(resolved.url === undefined ? {} : { url: resolved.url }),
        ...(hidden === undefined ? {} : { hidden }),
        ...(force === undefined ? {} : { force }),
      }),
      201,
    );
  })),
);

const getTabRoute = HttpRouter.add(
  'GET',
  '/api/browser/tabs/:tabId',
  httpHandler(Effect.gen(function* () {
    const tabId = yield* tabIdParam;
    const browser = yield* ServerBrowser;
    return yield* answer(browser.getTab(tabId));
  })),
);

const closeTabRoute = HttpRouter.add(
  'DELETE',
  '/api/browser/tabs/:tabId',
  httpHandler(Effect.gen(function* () {
    const { rejection } = yield* guardedBody;
    if (rejection) return rejection;
    const tabId = yield* tabIdParam;
    const browser = yield* ServerBrowser;
    return yield* browser.closeTab(tabId).pipe(
      Effect.as(HttpServerResponse.empty({ status: 204 })),
      Effect.catch((error: BrowserTabNotFoundError) => Effect.succeed(browserErrorResponse(error))),
    );
  })),
);

const navigateRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs/:tabId/navigate',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    if (typeof body.url !== 'string' && body.document === undefined) return badRequest('url or document is required.');
    const force = optionalBoolean(body, 'force');
    if (force === null) return badRequest('force must be true or false.');
    const resolved = yield* Effect.promise(() => resolveDocumentInput(body));
    if ('response' in resolved) return resolved.response;
    if (resolved.url === undefined) return badRequest('url or document is required.');
    const tabId = yield* tabIdParam;
    const browser = yield* ServerBrowser;
    return yield* answer(browser.navigate(tabId, resolved.url, { force: force === true }));
  })),
);

const reloadRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs/:tabId/reload',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    const ignoreCache = optionalBoolean(body, 'ignoreCache');
    const force = optionalBoolean(body, 'force');
    if (ignoreCache === null || force === null) return badRequest('ignoreCache and force must be true or false.');
    const tabId = yield* tabIdParam;
    const browser = yield* ServerBrowser;
    return yield* answer(browser.reload(tabId, { ignoreCache: ignoreCache === true, force: force === true }));
  })),
);

const historyRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs/:tabId/history',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    if (body.delta !== -1 && body.delta !== 1) return badRequest('delta must be -1 or 1.');
    const tabId = yield* tabIdParam;
    const browser = yield* ServerBrowser;
    return yield* answer(browser.goHistory(tabId, body.delta));
  })),
);

const loadRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs/:tabId/load',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    const force = optionalBoolean(body, 'force');
    if (force === null) return badRequest('force must be true or false.');
    const tabId = yield* tabIdParam;
    const browser = yield* ServerBrowser;
    return yield* answer(browser.loadTab(tabId, { force: force === true }));
  })),
);

/** PAN-6050 FR-6: Stream this tab / Render natively. */
const renderRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs/:tabId/render',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    if (body.render !== 'server' && body.render !== 'desktop') return badRequest("render must be 'server' or 'desktop'.");
    const tabId = yield* tabIdParam;
    const browser = yield* ServerBrowser;
    return yield* answer(browser.renderTab(tabId, body.render), 201);
  })),
);

export const browserRouteLayer = Layer.mergeAll(
  getStatusRoute,
  installEngineRoute,
  listTabsRoute,
  openTabRoute,
  getTabRoute,
  closeTabRoute,
  navigateRoute,
  reloadRoute,
  historyRoute,
  loadRoute,
  renderRoute,
);
