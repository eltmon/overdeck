/**
 * Browser download routes (PAN-6039 WI-14, D-9, FR-11) over a tab's downloads (tab-downloads.ts).
 * Every route is `admin` until P6; the GET needs a dashboard credential, the POSTs the mutation
 * guard. No path comes from the client: a download is found by tab and download id.
 *
 *   GET  /api/browser/tabs/:tabId/downloads/:downloadId         the saved file (Content-Disposition: attachment)
 *   POST /api/browser/tabs/:tabId/downloads/:downloadId/cancel  204; 409 download_not_in_progress
 *   POST /api/browser/tabs/:tabId/downloads/:downloadId/reveal  204 (shows the file in its folder on the server)
 *
 * Errors: 404 download_not_found (unknown tab or download, or its file is gone), 409
 * download_not_ready (GET or reveal while in progress, or after it failed or was cancelled).
 */
import { open } from 'node:fs/promises';

import { Effect, Layer, Stream } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { cancelTabDownload, findTabDownload, type TabDownload } from '../../../lib/browser/tab-downloads.js';
import { jsonResponse } from '../http-helpers.js';
import { PanOpen } from '../services/open.js';
import { downloadHeaders } from '../services/explorer/download-headers.js';
import { guardedBody } from './browser.js';
import { rejectUnauthorizedDashboardRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const notFound = () => jsonResponse({ error: 'download_not_found', message: 'That download is not known.' }, { status: 404 });
const notReady = (entry: TabDownload) =>
  jsonResponse(
    {
      error: 'download_not_ready',
      state: entry.item.state,
      message: entry.item.state === 'inProgress' ? 'The download is still in progress.' : 'The download did not finish.',
    },
    { status: 409 },
  );

const findParams = Effect.map(HttpRouter.params, (params) => findTabDownload(params['tabId'] ?? '', params['downloadId'] ?? ''));

const getFileRoute = HttpRouter.add(
  'GET',
  '/api/browser/tabs/:tabId/downloads/:downloadId',
  httpHandler(Effect.gen(function* () {
    const authError = rejectUnauthorizedDashboardRequest(yield* HttpServerRequest.HttpServerRequest);
    if (authError) return authError;
    const entry = yield* findParams;
    if (!entry) return notFound();
    if (entry.item.state !== 'completed' || entry.path === null) return notReady(entry);
    const path = entry.path;
    const handle = yield* Effect.promise(() => open(path, 'r').catch(() => null));
    if (!handle) return notFound();
    const size = (yield* Effect.promise(() => handle.stat())).size;
    // createReadStream closes the handle when the stream ends or is destroyed.
    const body = Stream.fromAsyncIterable<Uint8Array, unknown>(handle.createReadStream(), (error) => error);
    return HttpServerResponse.stream(body, { headers: downloadHeaders(entry.item.fileName, { inline: false, size }) });
  })),
);

const cancelRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs/:tabId/downloads/:downloadId/cancel',
  httpHandler(Effect.gen(function* () {
    const { rejection } = yield* guardedBody;
    if (rejection) return rejection;
    const params = yield* HttpRouter.params;
    const tabId = params['tabId'] ?? '';
    const downloadId = params['downloadId'] ?? '';
    if (!findTabDownload(tabId, downloadId)) return notFound();
    const cancelled = yield* Effect.promise(() => cancelTabDownload(tabId, downloadId));
    return cancelled
      ? HttpServerResponse.empty({ status: 204 })
      : jsonResponse({ error: 'download_not_in_progress', message: 'Only a download in progress can be cancelled.' }, { status: 409 });
  })),
);

const revealRoute = HttpRouter.add(
  'POST',
  '/api/browser/tabs/:tabId/downloads/:downloadId/reveal',
  httpHandler(Effect.gen(function* () {
    const { rejection } = yield* guardedBody;
    if (rejection) return rejection;
    const entry = yield* findParams;
    if (!entry) return notFound();
    if (entry.item.state !== 'completed' || entry.path === null) return notReady(entry);
    const opener = yield* PanOpen;
    return yield* opener.openInEditor({ editor: 'file-manager', reveal: true, cwd: entry.path }).pipe(
      Effect.as(HttpServerResponse.empty({ status: 204 })),
      Effect.catch((error) => Effect.succeed(jsonResponse({ error: 'reveal_failed', message: error.message }, { status: 500 }))),
    );
  })),
);

export const browserDownloadsRouteLayer = Layer.mergeAll(getFileRoute, cancelRoute, revealRoute);
