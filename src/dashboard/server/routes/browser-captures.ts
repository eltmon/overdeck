/**
 * User capture routes (PAN-6052, browser epic PAN-6035 pillar P16, PRD §6.4). Every route needs the
 * `admin` scope (route-scopes.ts); mutations pass the dashboard mutation guard first, reads a
 * dashboard credential. No path comes from the client: a capture is named by its file name, which
 * must match `BROWSER_CAPTURE_NAME_PATTERN` and resolve inside the captures folder.
 *
 *   POST   /api/browser/tabs/:tabId/screenshot      201 BrowserCapture
 *   POST   /api/browser/tabs/:tabId/recording       { action: 'start', keyStyle } → 201; { action: 'stop' } → 200 { capture, truncated }
 *   GET    /api/browser/captures                    BrowserCaptureList (newest first, at most 200)
 *   GET    /api/browser/captures/:name              the file, streamed inline (single Range)
 *   DELETE /api/browser/captures/:name              204
 *   POST   /api/browser/captures/:name/reveal       204 (shows the file in its folder on the server)
 *   POST   /api/browser/captures/prune              { removed }
 *
 * Errors answer `{ error, message }` with the copy in `browserCaptureFailureCopy`. Retention runs
 * once when the layer is built.
 */
import { constants } from 'node:fs';
import { open } from 'node:fs/promises';

import {
  BrowserRecordingRequest,
  browserCaptureFailureMessage,
  type BrowserCapture,
  type BrowserRecordingFrameRate,
} from '@overdeck/contracts';
import { Data, Effect, Layer, Option, Schema, Stream } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { readBrowserConfig } from '../../../lib/browser/config.js';
import {
  BrowserCaptureError,
  capturePath,
  deleteCapture,
  listCaptures,
  pruneCaptures,
  readCapture,
} from '../../../lib/browser/captures/capture-store.js';
import { BrowserAgentError } from '../../../lib/browser/agent-refs.js';
import { startUserRecording, stopUserRecording } from '../../../lib/browser/captures/user-recording.js';
import { takeUserScreenshot } from '../../../lib/browser/captures/user-screenshot.js';
import type { ServerTab } from '../../../lib/browser/host-types.js';
import { BrowserTabNotFoundError, BrowserTabNotLiveError, ServerBrowser } from '../../../lib/browser/server-browser.js';
import { getOverdeckHome } from '../../../lib/paths.js';
import { jsonResponse } from '../http-helpers.js';
import { PanOpen } from '../services/open.js';
import { guardedBody } from './browser.js';
import { rejectUnauthorizedDashboardRequest } from './dashboard-auth.js';
import { parseRange } from './explorer.js';
import { httpHandler } from './http-handler.js';

export interface CaptureSettings {
  readonly retentionDays: number;
  readonly frameRate: BrowserRecordingFrameRate;
  readonly showInput: boolean;
}

export interface CaptureRouteDeps {
  readonly home: () => string;
  readonly now: () => number;
  readonly settings: () => CaptureSettings;
  readonly warn: (message: string, error?: unknown) => void;
  /** Injectable for tests; default the P16 host operations. */
  readonly screenshot?: (tab: ServerTab, deps: CaptureRouteDeps) => Promise<BrowserCapture>;
  readonly startRecording?: (
    tab: ServerTab,
    keyStyle: 'mac' | 'pc',
    deps: CaptureRouteDeps,
    protect: (tabId: string) => Promise<() => void>,
  ) => Promise<unknown>;
  readonly stopRecording?: (tab: ServerTab) => Promise<unknown>;
}

const defaultDeps: CaptureRouteDeps = {
  home: getOverdeckHome,
  now: Date.now,
  settings: () => {
    const config = readBrowserConfig();
    return { retentionDays: config.captureRetentionDays, frameRate: config.recordingFrameRate, showInput: config.recordingShowInput };
  },
  warn: (message, error) => console.warn(message, error instanceof Error ? error.message : (error ?? '')),
};

const STATUS: Record<string, number> = {
  tab_not_found: 404,
  capture_not_found: 404,
  tab_not_live: 409,
  recording_active: 409,
  recording_busy: 409,
  recording_not_active: 409,
  capture_timeout: 503,
  capture_failed: 503,
  recording_failed: 503,
};

const failWith = (code: string, message: string) => jsonResponse({ error: code, message }, { status: STATUS[code] ?? 500 });

/** A rejected promise from a capture operation, carried to {@link captureErrorResponse}. */
class CaptureRouteFailure extends Data.TaggedError('CaptureRouteFailure')<{ readonly cause: unknown }> {}

/** Maps a capture or host failure to its HTTP answer. */
export function captureErrorResponse(failure: unknown): HttpServerResponse.HttpServerResponse {
  const error = failure instanceof CaptureRouteFailure ? failure.cause : failure;
  if (error instanceof BrowserCaptureError) return failWith(error.code, error.message);
  // PAN-6050 D-8: a native tab cannot record without the engine; the pane matches this exact
  // sentence to offer Stream this tab, so it must reach the client unchanged.
  if (error instanceof BrowserAgentError && error.code === 'browser_native_unsupported') {
    return jsonResponse({ error: error.code, message: error.message }, { status: 409 });
  }
  if (error instanceof BrowserTabNotFoundError) return failWith('tab_not_found', browserCaptureFailureMessage('tab_not_found'));
  if (error instanceof BrowserTabNotLiveError) return failWith('tab_not_live', browserCaptureFailureMessage('tab_not_live'));
  return failWith('capture_failed', browserCaptureFailureMessage('capture_failed', { reason: error instanceof Error ? error.message : String(error) }));
}

/** A capture opened in a browser tab may only show itself. */
export const CAPTURE_CONTENT_SECURITY_POLICY = "default-src 'none'; img-src 'self'; media-src 'self'; style-src 'unsafe-inline'";

const decodeRecording = Schema.decodeUnknownOption(BrowserRecordingRequest);
const nameParam = Effect.map(HttpRouter.params, (params) => params['name'] ?? '');
const tabParam = Effect.map(HttpRouter.params, (params) => params['tabId'] ?? '');

/** Runs `work` on the live tab and maps every failure to its HTTP answer. */
const onLiveTab = (
  tabId: string,
  lane: 'system' | 'observe',
  work: (tab: ServerTab) => Promise<HttpServerResponse.HttpServerResponse>,
) =>
  Effect.gen(function* () {
    const browser = yield* ServerBrowser;
    return yield* browser
      .withTab(tabId, (tab) => Effect.tryPromise({ try: () => work(tab), catch: (cause) => new CaptureRouteFailure({ cause }) }), { lane })
      .pipe(Effect.catch((error: unknown) => Effect.succeed(captureErrorResponse(error))));
  });

/** Answers `work`, mapping a rejected capture operation to its HTTP answer. */
const attempt = (work: () => Promise<HttpServerResponse.HttpServerResponse>) =>
  Effect.promise(() => work().catch((error: unknown) => captureErrorResponse(error)));

/** The capture file streamed inline with its MIME type; HEAD answers the headers only. */
async function streamCapture(home: string, name: string, method: string, range: string | undefined) {
  const capture = await readCapture(home, name);
  const path = await capturePath(home, name);
  const headers: Record<string, string> = {
    'Content-Type': capture.mimeType,
    'Content-Disposition': `inline; filename="${capture.name}"`,
    'X-Content-Type-Options': 'nosniff',
    // `default-src 'none'` alone blocks Chromium's own media document from playing the video
    // (checked 2026-12-07, chromium-1243); its viewer also needs inline styles.
    'Content-Security-Policy': CAPTURE_CONTENT_SECURITY_POLICY,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  };
  // The Node adapter never reads a HEAD body, so HEAD opens nothing.
  if (method === 'HEAD') return HttpServerResponse.empty({ status: 200, headers: { ...headers, 'Content-Length': String(capture.sizeBytes) } });
  // O_NONBLOCK so a FIFO swapped in after the check cannot hang the open.
  const handle = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
  let streaming = false;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw BrowserCaptureError.of('capture_not_found');
    const parsed = parseRange(range, info.size);
    if (parsed.kind === 'unsatisfiable') {
      return HttpServerResponse.empty({ status: 416, headers: { ...headers, 'Content-Range': `bytes */${info.size}` } });
    }
    const partial = parsed.kind === 'partial';
    const length = partial ? parsed.end - parsed.start + 1 : info.size;
    const stream = partial ? handle.createReadStream({ start: parsed.start, end: parsed.end }) : handle.createReadStream();
    streaming = true;
    // Ending or interrupting the iterator destroys the Node stream, which closes the handle.
    return HttpServerResponse.stream(Stream.fromAsyncIterable<Uint8Array, unknown>(stream, (error) => error), {
      status: partial ? 206 : 200,
      headers: {
        ...headers,
        'Content-Length': String(length),
        ...(partial ? { 'Content-Range': `bytes ${parsed.start}-${parsed.end}/${info.size}` } : {}),
      },
    });
  } finally {
    if (!streaming) await handle.close();
  }
}

/** The capture route layer over `deps`. */
export function makeBrowserCapturesRouteLayer(deps: CaptureRouteDeps = defaultDeps) {
  const screenshot = deps.screenshot ?? ((tab, d) => takeUserScreenshot(tab, { home: d.home(), now: d.now, retentionDays: d.settings().retentionDays }));
  const startRecording =
    deps.startRecording ??
    ((tab, keyStyle, d, protect) => {
      const settings = d.settings();
      return startUserRecording(tab, { keyStyle }, {
        home: d.home(),
        now: d.now,
        settings: () => ({ frameRate: settings.frameRate, showInput: settings.showInput, retentionDays: settings.retentionDays }),
        protect,
      });
    });
  const stopRecording = deps.stopRecording ?? stopUserRecording;

  const screenshotRoute = HttpRouter.add(
    'POST',
    '/api/browser/tabs/:tabId/screenshot',
    httpHandler(Effect.gen(function* () {
      const { rejection } = yield* guardedBody;
      if (rejection) return rejection;
      const tabId = yield* tabParam;
      return yield* onLiveTab(tabId, 'system', async (tab) => jsonResponse(await screenshot(tab, deps), { status: 201 }));
    })),
  );

  const recordingRoute = HttpRouter.add(
    'POST',
    '/api/browser/tabs/:tabId/recording',
    httpHandler(Effect.gen(function* () {
      const { rejection, body } = yield* guardedBody;
      if (rejection) return rejection;
      const decoded = decodeRecording(body);
      if (Option.isNone(decoded)) {
        return jsonResponse(
          { error: 'bad_request', message: "The body must be { action: 'start', keyStyle: 'mac' | 'pc' } or { action: 'stop' }." },
          { status: 400 },
        );
      }
      const tabId = yield* tabParam;
      const browser = yield* ServerBrowser;
      const protect = (id: string) => Effect.runPromise(browser.protect(id, 'recording'));
      const request = decoded.value;
      return yield* onLiveTab(tabId, 'observe', async (tab) =>
        request.action === 'start'
          ? jsonResponse(await startRecording(tab, request.keyStyle, deps, protect), { status: 201 })
          : jsonResponse(await stopRecording(tab)),
      );
    })),
  );

  const listRoute = HttpRouter.add(
    'GET',
    '/api/browser/captures',
    httpHandler(Effect.gen(function* () {
      const authError = rejectUnauthorizedDashboardRequest(yield* HttpServerRequest.HttpServerRequest);
      if (authError) return authError;
      return yield* attempt(async () => jsonResponse(await listCaptures(deps.home())));
    })),
  );

  const fileRoute = HttpRouter.add(
    'GET',
    '/api/browser/captures/:name',
    httpHandler(Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const authError = rejectUnauthorizedDashboardRequest(request);
      if (authError) return authError;
      const name = yield* nameParam;
      const range = request.headers['range'];
      return yield* attempt(() => streamCapture(deps.home(), name, request.method, typeof range === 'string' ? range : undefined));
    })),
  );

  const deleteRoute = HttpRouter.add(
    'DELETE',
    '/api/browser/captures/:name',
    httpHandler(Effect.gen(function* () {
      const { rejection } = yield* guardedBody;
      if (rejection) return rejection;
      const name = yield* nameParam;
      return yield* attempt(async () => {
        await deleteCapture(deps.home(), name);
        return HttpServerResponse.empty({ status: 204 });
      });
    })),
  );

  const revealRoute = HttpRouter.add(
    'POST',
    '/api/browser/captures/:name/reveal',
    httpHandler(Effect.gen(function* () {
      const { rejection } = yield* guardedBody;
      if (rejection) return rejection;
      const name = yield* nameParam;
      const path = yield* Effect.promise(() => capturePath(deps.home(), name).catch((error: unknown) => error as Error));
      if (path instanceof Error) return captureErrorResponse(path);
      const opener = yield* PanOpen;
      return yield* opener.openInEditor({ editor: 'file-manager', reveal: true, cwd: path }).pipe(
        Effect.as(HttpServerResponse.empty({ status: 204 })),
        Effect.catch((error) => Effect.succeed(jsonResponse({ error: 'reveal_failed', message: error.message }, { status: 500 }))),
      );
    })),
  );

  const pruneRoute = HttpRouter.add(
    'POST',
    '/api/browser/captures/prune',
    httpHandler(Effect.gen(function* () {
      const { rejection } = yield* guardedBody;
      if (rejection) return rejection;
      return yield* attempt(async () =>
        jsonResponse(await pruneCaptures({ home: deps.home(), now: deps.now(), retentionDays: deps.settings().retentionDays })),
      );
    })),
  );

  // D-3: retention once at dashboard start; never blocks the start. D-8: no recording survives a
  // restart, so every `.part` file goes.
  const pruneAtStart = Layer.effectDiscard(
    Effect.sync(() => {
      void pruneCaptures({ home: deps.home(), now: deps.now(), retentionDays: deps.settings().retentionDays, allParts: true }).catch((error: unknown) =>
        deps.warn('[browser] capture retention failed:', error),
      );
    }),
  );

  return Layer.mergeAll(screenshotRoute, recordingRoute, listRoute, fileRoute, deleteRoute, revealRoute, pruneRoute, pruneAtStart);
}

export const browserCapturesRouteLayer = makeBrowserCapturesRouteLayer();
