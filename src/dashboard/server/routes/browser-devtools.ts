/**
 * Docked DevTools routes (PAN-6049 WI-6, browser epic P13). Three routes:
 *
 * - `POST /api/browser/tabs/:tabId/devtools` opens DevTools for a tab: it checks the relay can
 *   attach (Playwright internals, D-4) and that the engine has a bundled frontend, then answers
 *   `BrowserDevToolsOpenResult` (`frontendPath`, `socketPath`). 404 `tab_not_found`, 409
 *   `tab_not_live` (a crashed tab is never relaunched by opening DevTools) or `devtools_limit`,
 *   503 `devtools_unsupported` or `devtools_frontend_unavailable`; engine failures go through
 *   `browserErrorResponse`.
 * - `GET /api/browser/devtools/:revision/*` serves a frontend file read from the engine
 *   (`devtools-frontend.ts`); `devtools_app.html` carries the storage shim. The file path is read
 *   from the raw request URL: the router matches case-insensitively, DevTools paths contain
 *   capitals (`Images/`), and WHATWG URL parsing would collapse `%2e%2e` before validation.
 *   `route-scopes.ts` has no row for it (a `:param` matches one segment and the table has no
 *   wildcard), so it falls to the table's `admin` default, which is its intended scope (D-7).
 * - `GET /ws/browser-devtools?tabId=<id>` relays CDP between the DevTools frontend and the tab's
 *   page (`devtools-relay.ts`). Auth is the dashboard's upgrade gate with the `admin` scope, as
 *   `/ws/browser`. Close codes: `BROWSER_DEVTOOLS_CLOSE` (4401 revoked, 4404 tab gone, 4409 limit,
 *   4410 page replaced, 4501 unsupported); 1009 for an inbound message over 16 MiB or more than
 *   64 MiB of unsent output.
 *
 * The frontend runs in a same-origin `<iframe>` (D-5). Accepted risk: Chromium's DevTools code
 * runs with the dashboard's origin, so a bug in it that executes page-supplied script could call
 * dashboard APIs. Only `admin` dashboard credentials can open it (D-8); the storage shim keeps it
 * away from the dashboard's own storage keys. No Chromium debugging port is ever opened (D-2).
 */
import { join } from 'node:path';

import * as NodeHttpServerRequest from '@effect/platform-node/NodeHttpServerRequest';
import {
  BROWSER_DEVTOOLS_CLOSE,
  BROWSER_DEVTOOLS_ENTRY,
  BROWSER_DEVTOOLS_FRONTEND_PREFIX,
  BROWSER_DEVTOOLS_MAX_PER_TAB,
  BROWSER_DEVTOOLS_SOCKET_PATH,
  type BrowserDevToolsOpenResult,
} from '@overdeck/contracts';
import { Cause, Deferred, Effect, Exit, Layer, Queue, type Scope, Stream } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/http';
import * as Socket from 'effect/socket/Socket';
import type { Page } from 'playwright-core';

import {
  createDevToolsFrontend,
  frontendHeaders,
  injectStorageShim,
  type DevToolsFrontend,
} from '../../../lib/browser/devtools-frontend.js';
import { openDevToolsRelay, resolveRawSession, type DevToolsRelay } from '../../../lib/browser/devtools-relay.js';
import { createDevToolsTabs, setDevToolsInspectSink, type DevToolsTabs } from '../../../lib/browser/devtools-tabs.js';
import { toServerBrowserError } from '../../../lib/browser/host-errors.js';
import { BrowserTabNotFoundError, ServerBrowser, type ServerBrowserError } from '../../../lib/browser/server-browser.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { jsonResponse } from '../http-helpers.js';
import { authorizeDashboardUpgrade, channelOfRequest } from '../ws-auth.js';
import { withRpcRevocation } from '../ws-rpc-auth.js';
import { browserErrorResponse } from './browser.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { queueingWriter, receiveLoop } from './browser-socket-loop.js';
import { httpHandler } from './http-handler.js';
import type { HeaderMap } from './origin-validation.js';

const MAX_OUTPUT_BYTES = 64 * 1024 * 1024;
const MESSAGE_TOO_BIG = 1009;
const INTERNAL_ERROR = 1011;

/** The dock shows these (PRD §6). */
export const DEVTOOLS_MESSAGES = {
  tab_not_live: 'The page crashed. Reload it, then open DevTools again.',
  devtools_limit: `DevTools is already open ${BROWSER_DEVTOOLS_MAX_PER_TAB} times for this tab. Close one first.`,
  devtools_unsupported:
    "DevTools cannot attach to this tab: this Overdeck build's Playwright does not expose the session DevTools needs. Update Overdeck.",
  devtools_frontend_unavailable:
    "This browser engine has no built-in DevTools. Run `pan browser setup` to use Overdeck's Chromium, or point `browser.executable` at a full Chromium.",
} as const;

interface DevToolsState {
  readonly registry: DevToolsTabs;
  readonly frontend: DevToolsFrontend;
  /** Whether this playwright-core exposes the raw session; learned on the first open. */
  supported: boolean | null;
}

/** Runs a host effect as a Promise that rejects with the typed error itself. */
const runOrThrow = async <A, E>(effect: Effect.Effect<A, E>): Promise<A> => {
  const exit = await Effect.runPromiseExit(effect);
  if (Exit.isSuccess(exit)) return exit.value;
  throw Cause.squash(exit.cause);
};

// One registry and frontend per browser host, created the first time a route runs.
const states = new WeakMap<ServerBrowser['Service'], DevToolsState>();

function stateFor(browser: ServerBrowser['Service']): DevToolsState {
  const existing = states.get(browser);
  if (existing) return existing;
  const registry = createDevToolsTabs({
    now: () => Date.now(),
    protect: (tabId) => runOrThrow(browser.protect(tabId, 'devtools')),
  });
  const frontend = createDevToolsFrontend({
    cacheDir: join(getOverdeckHome(), 'browser', 'devtools-frontend'),
    readerPage: () => runOrThrow(browser.devToolsReaderPage),
  });
  const state: DevToolsState = { registry, frontend, supported: null };
  states.set(browser, state);
  setDevToolsInspectSink(registry.requestInspect);
  Effect.runFork(
    Stream.runForEach(browser.events, (event) =>
      Effect.sync(() => {
        if (event.type === 'closed') registry.closeTab(event.tabId);
      }),
    ),
  );
  return state;
}

/** `gone`, `not_live` (Crashed or Unavailable: opening DevTools never relaunches it) or `ok`. */
const tabState = (browser: ServerBrowser['Service'], tabId: string) =>
  browser.getTab(tabId).pipe(
    Effect.map((snapshot) =>
      snapshot.lifecycle._tag === 'Crashed' || snapshot.lifecycle._tag === 'Unavailable' ? ('not_live' as const) : ('ok' as const),
    ),
    Effect.catch(() => Effect.succeed('gone' as const)),
  );

/** Opens and detaches a throwaway page session to see whether the relay can attach. */
async function relaySupported(state: DevToolsState, page: Page): Promise<boolean> {
  if (state.supported !== null) return state.supported;
  const cdp = await page.context().newCDPSession(page);
  try {
    state.supported = resolveRawSession(page.context(), cdp) !== null;
  } finally {
    await cdp.detach().catch(() => undefined);
  }
  return state.supported;
}

export function devToolsOpenResult(revision: string, tabId: string): BrowserDevToolsOpenResult {
  return {
    revision,
    frontendPath: `${BROWSER_DEVTOOLS_FRONTEND_PREFIX}/${revision}/${BROWSER_DEVTOOLS_ENTRY}`,
    socketPath: `${BROWSER_DEVTOOLS_SOCKET_PATH}?tabId=${encodeURIComponent(tabId)}`,
  };
}

const openRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs/:tabId/devtools',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const rejection = rejectUnsafeDashboardMutationRequest(request);
      if (rejection) return rejection;
      const tabId = (yield* HttpRouter.params)['tabId'] ?? '';
      const browser = yield* ServerBrowser;
      const state = stateFor(browser);
      const current = yield* tabState(browser, tabId);
      if (current === 'gone') return jsonResponse({ error: 'tab_not_found', tabId }, { status: 404 });
      if (current === 'not_live') {
        return jsonResponse({ error: 'tab_not_live', message: DEVTOOLS_MESSAGES.tab_not_live }, { status: 409 });
      }
      if (state.registry.count(tabId) >= BROWSER_DEVTOOLS_MAX_PER_TAB) {
        return jsonResponse({ error: 'devtools_limit', message: DEVTOOLS_MESSAGES.devtools_limit }, { status: 409 });
      }
      return yield* Effect.gen(function* () {
        const supported = yield* browser.withLiveTab(tabId, (tab) => relaySupported(state, tab.page));
        if (!supported) {
          return jsonResponse({ error: 'devtools_unsupported', message: DEVTOOLS_MESSAGES.devtools_unsupported }, { status: 503 });
        }
        const entry = yield* Effect.tryPromise({ try: () => state.frontend.ensureEntry(), catch: toServerBrowserError });
        if ('unavailable' in entry) {
          return jsonResponse(
            {
              error: 'devtools_frontend_unavailable',
              message: DEVTOOLS_MESSAGES.devtools_frontend_unavailable,
              fixCommand: 'pan browser setup',
            },
            { status: 503 },
          );
        }
        return jsonResponse(devToolsOpenResult(entry.revision, tabId));
      }).pipe(Effect.catch((error: ServerBrowserError) => Effect.succeed(browserErrorResponse(error))));
    }),
  ),
);

/**
 * `<revision>` and the file path of a frontend request, from the raw request URL. Each segment is
 * decoded once and never lowercased; null when the URL does not have the shape or does not decode.
 */
export function parseAssetRequest(url: string): { readonly revision: string; readonly path: string } | null {
  const raw = url.split('?', 1)[0]!.split('#', 1)[0]!;
  const prefix = `${BROWSER_DEVTOOLS_FRONTEND_PREFIX}/`;
  if (raw.slice(0, prefix.length).toLowerCase() !== prefix) return null;
  const segments = raw.slice(prefix.length).split('/');
  if (segments.length < 2) return null;
  try {
    const [revision, ...rest] = segments.map((segment) => decodeURIComponent(segment));
    return { revision: revision!, path: rest.join('/') };
  } catch {
    return null;
  }
}

const notFound = () => jsonResponse({ error: 'not_found' }, { status: 404 });

const assetRoute = HttpRouter.add(
  'GET',
  '/api/browser/devtools/:revision/*',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnauthorizedDashboardRequest(request);
      if (authError) return authError;
      const parsed = parseAssetRequest(request.url);
      if (!parsed) return notFound();
      const state = stateFor(yield* ServerBrowser);
      const asset = yield* Effect.promise(() => state.frontend.asset(parsed.revision, parsed.path).catch(() => null));
      if (!asset) return notFound();
      const { 'Content-Type': contentType, ...headers } = frontendHeaders(parsed.path);
      const body =
        parsed.path === BROWSER_DEVTOOLS_ENTRY
          ? new TextEncoder().encode(injectStorageShim(new TextDecoder().decode(asset.body)))
          : asset.body;
      return HttpServerResponse.uint8Array(body, { contentType, headers });
    }),
  ),
);

type Opened =
  | { readonly _tag: 'relay'; readonly relay: DevToolsRelay }
  | { readonly _tag: 'unsupported' }
  | { readonly _tag: 'failed'; readonly error: ServerBrowserError };

interface Ending {
  readonly code: number;
  readonly reason: string;
  /** Unsent output overflowed: the close frame would wait behind it, so the socket is dropped. */
  readonly drop?: boolean;
}

const relaySession = (
  browser: ServerBrowser['Service'],
  state: DevToolsState,
  request: HttpServerRequest.HttpServerRequest,
  tabId: string,
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const incoming = NodeHttpServerRequest.toIncomingMessage(request);
      // Without deflate every unsent byte is in the socket buffer the 64 MiB bound reads.
      delete incoming.headers['sec-websocket-extensions'];
      const transport = incoming.socket;
      const outgoing = yield* Queue.unbounded<{ readonly text: string; readonly bytes: number }>();
      const end = yield* Deferred.make<Ending>();
      let queuedBytes = 0;
      let ended = false;
      const finish = (ending: Ending) => {
        if (ended) return;
        ended = true;
        Deferred.doneUnsafe(end, Effect.succeed(ending));
      };
      const send = (text: string) => {
        if (ended) return;
        const bytes = Buffer.byteLength(text);
        if (transport.writableLength + queuedBytes + bytes > MAX_OUTPUT_BYTES) {
          finish({ code: MESSAGE_TOO_BIG, reason: 'output too big', drop: true });
          return;
        }
        queuedBytes += bytes;
        Queue.offerUnsafe(outgoing, { text, bytes });
      };
      // D-16: a closed tab ends with 4404; a replaced page (crash recovery) with 4410.
      const pageClosed = () =>
        void runOrThrow(tabState(browser, tabId)).then((current) =>
          finish(
            current === 'gone'
              ? { code: BROWSER_DEVTOOLS_CLOSE.tabGone, reason: 'tab closed' }
              : { code: BROWSER_DEVTOOLS_CLOSE.pageReplaced, reason: 'page replaced' },
          ),
        );

      // Acquired before the upgrade, so a failed upgrade still detaches the CDP session.
      const opened = yield* Effect.acquireRelease(
        browser
          .withLiveTab(tabId, (tab) => openDevToolsRelay({ page: tab.page, send, onClosed: pageClosed }))
          .pipe(
            Effect.map((relay): Opened => ('unsupported' in relay ? { _tag: 'unsupported' } : { _tag: 'relay', relay })),
            Effect.catch((error: ServerBrowserError) => Effect.succeed<Opened>({ _tag: 'failed', error })),
          ),
        (result) => (result._tag === 'relay' ? Effect.promise(() => result.relay.close()) : Effect.void),
      );
      let attached: (() => void) | 'limit' | null = null;
      if (opened._tag === 'relay') {
        const relay = opened.relay;
        attached = state.registry.attach(tabId, {
          inspect: (backendNodeId) => relay.inspect(backendNodeId),
          // registry.closeTab: the tab closed.
          close: async () => {
            finish({ code: BROWSER_DEVTOOLS_CLOSE.tabGone, reason: 'tab closed' });
            await relay.close();
          },
        });
        const detach = attached;
        if (detach !== 'limit') yield* Effect.addFinalizer(() => Effect.sync(detach));
      }

      const socket = yield* request.upgrade;
      const write = yield* queueingWriter(socket);
      const closeWith = (code: number, reason: string) =>
        write(new Socket.CloseEvent(code, reason)).pipe(Effect.andThen(Effect.never));
      const serve = (
        receive: (chunk: Uint8Array | string) => Effect.Effect<void, unknown, Scope.Scope> | void,
        sending: Effect.Effect<void, unknown, Scope.Scope>,
      ) =>
        receiveLoop(socket, receive).pipe(
          Effect.flatMap((reading) => Effect.raceFirst(reading, sending)),
          Effect.ignore,
        );

      if (opened._tag === 'failed') {
        const gone = opened.error instanceof BrowserTabNotFoundError;
        yield* serve(
          () => undefined,
          gone ? closeWith(BROWSER_DEVTOOLS_CLOSE.tabGone, 'tab closed') : closeWith(INTERNAL_ERROR, 'browser error'),
        );
        return HttpServerResponse.empty();
      }
      if (opened._tag === 'unsupported') {
        yield* serve(() => undefined, closeWith(BROWSER_DEVTOOLS_CLOSE.unsupported, 'unsupported'));
        return HttpServerResponse.empty();
      }
      if (attached === 'limit') {
        yield* serve(() => undefined, closeWith(BROWSER_DEVTOOLS_CLOSE.limit, 'limit'));
        return HttpServerResponse.empty();
      }

      const relay = opened.relay;
      const decoder = new TextDecoder();
      const receive = (chunk: Uint8Array | string) => {
        const text = typeof chunk === 'string' ? chunk : decoder.decode(chunk);
        if (relay.handleClientText(text) === 'too_big') finish({ code: MESSAGE_TOO_BIG, reason: 'message too big' });
      };
      const drain = Effect.forever(
        Queue.take(outgoing).pipe(
          Effect.flatMap((item) => {
            queuedBytes -= item.bytes;
            return write(item.text);
          }),
        ),
      );
      const ending = Deferred.await(end).pipe(
        Effect.flatMap((how) =>
          how.drop
            ? write(new Socket.CloseEvent(how.code, how.reason)).pipe(
                Effect.ignore,
                Effect.andThen(Effect.sync(() => transport.destroy())),
              )
            : closeWith(how.code, how.reason),
        ),
      );
      yield* serve(receive, Effect.raceFirst(drain, ending)).pipe(
        Effect.onInterrupt(() => Effect.sync(() => transport.destroy())),
      );
      return HttpServerResponse.empty();
    }),
  );

const socketRoute = HttpRouter.add(
  'GET',
  '/ws/browser-devtools',
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // D-6: trusted Origin, then a credential with the admin scope (channel-aware), as /ws/browser.
    const auth = authorizeDashboardUpgrade(request.headers as HeaderMap, request.method, 'admin', channelOfRequest(request));
    if (!auth.ok) return jsonResponse({ error: auth.message }, { status: auth.status });
    if (request.headers['upgrade']?.toLowerCase() !== 'websocket') return HttpServerResponse.text('Not Found', { status: 404 });
    const tabId = new URL(request.url, 'http://localhost').searchParams.get('tabId');
    if (!tabId) return jsonResponse({ error: 'bad_request', message: 'tabId is required.' }, { status: 400 });
    const browser = yield* ServerBrowser;
    const state = stateFor(browser);
    // A crashed tab is never relaunched by DevTools: the socket upgrades and closes with 4410.
    const current = yield* tabState(browser, tabId);
    const session =
      current === 'ok'
        ? relaySession(browser, state, request, tabId)
        : Effect.scoped(
            Effect.gen(function* () {
              const socket = yield* request.upgrade;
              const write = yield* queueingWriter(socket);
              const code = current === 'gone' ? BROWSER_DEVTOOLS_CLOSE.tabGone : BROWSER_DEVTOOLS_CLOSE.pageReplaced;
              yield* Effect.gen(function* () {
                const reading = yield* receiveLoop(socket, () => undefined);
                yield* write(new Socket.CloseEvent(code, current === 'gone' ? 'tab closed' : 'page crashed'));
                return yield* reading;
              }).pipe(Effect.ignore);
              return HttpServerResponse.empty();
            }),
          );
    const guarded = session.pipe(
      Effect.catch((error: unknown) =>
        Effect.succeed(jsonResponse({ error: 'browser_error', message: error instanceof Error ? error.message : String(error) }, { status: 500 })),
      ),
    );
    return yield* withRpcRevocation(guarded, auth.credential, request);
  }),
);

export const browserDevToolsRouteLayer = Layer.mergeAll(openRoute, assetRoute, socketRoute);
