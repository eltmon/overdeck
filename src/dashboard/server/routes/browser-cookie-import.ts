/**
 * Cookie-import routes (PAN-6045, P9 of the browser epic PAN-6035, PRD §5.12).
 *
 * Thin routes over the `BrowserCookieImport` service (src/lib/browser/cookie-import/service.ts).
 * Every route has an `admin` row in route-scopes.ts: cookies are operator secrets, and agents get
 * no import route or tool (NFR-5). Every mutation calls the dashboard mutation guard first.
 *
 *   GET  /api/browser/cookie-import/sources               → BrowserCookieImportSourceList
 *   POST /api/browser/cookie-import/check                 BrowserCookieImportCheckInput → BrowserCookieImportCheck
 *   POST /api/browser/cookie-import/:checkId/run          { target } → 202 BrowserCookieImportRunStatus
 *   GET  /api/browser/cookie-import/:checkId              → BrowserCookieImportRunStatus
 *   POST /api/browser/cookie-import/open-full-disk-access → 204 (macOS)
 *
 * Errors: 400 bad_request; 403 cookie_import_disabled (reason policyDenied); 404 check_not_found
 * (reason checkExpired); every other failure 409 cookie_import_failed { reason, title, message },
 * the approved copy (`browserCookieImportFailureCopy`). No answer carries a cookie value.
 */
import { BrowserCookieImportCheckInput, BrowserCookieImportTarget } from '@overdeck/contracts';
import { Effect, Layer, Option, Schema } from 'effect';
import { HttpRouter, HttpServerResponse } from 'effect/unstable/http';

import { BrowserCookieImport, type BrowserCookieImportError } from '../../../lib/browser/cookie-import/service.js';
import { jsonResponse } from '../http-helpers.js';
import { badRequest, guardedBody } from './browser.js';
import { httpHandler } from './http-handler.js';

/** Maps a cookie-import error to its HTTP answer. */
export function cookieImportErrorResponse(error: BrowserCookieImportError) {
  if (error.reason === 'policyDenied') {
    return jsonResponse({ error: 'cookie_import_disabled', reason: error.reason, message: error.detail }, { status: 403 });
  }
  if (error.reason === 'checkExpired') {
    return jsonResponse({ error: 'check_not_found', reason: error.reason, message: error.detail }, { status: 404 });
  }
  return jsonResponse({ error: 'cookie_import_failed', reason: error.reason, title: error.title, message: error.detail }, { status: 409 });
}

const answer = <A, R>(effect: Effect.Effect<A, BrowserCookieImportError, R>, status = 200) =>
  effect.pipe(
    Effect.map((value) => jsonResponse(value, { status })),
    Effect.catch((error: BrowserCookieImportError) => Effect.succeed(cookieImportErrorResponse(error))),
  );

const decodeCheckInput = Schema.decodeUnknownOption(BrowserCookieImportCheckInput);
const decodeTarget = Schema.decodeUnknownOption(BrowserCookieImportTarget);
const checkIdParam = Effect.map(HttpRouter.params, (params) => params['checkId'] ?? '');

const listSourcesRoute = HttpRouter.add(
  'GET',
  '/api/browser/cookie-import/sources',
  httpHandler(Effect.gen(function* () {
    const service = yield* BrowserCookieImport;
    return yield* answer(service.listSources);
  })),
);

const checkRoute = HttpRouter.add(
  'POST',
  '/api/browser/cookie-import/check',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    const input = decodeCheckInput(body);
    if (Option.isNone(input)) {
      return badRequest("Send { kind: 'browser', sourceId, profileDirectory } or { kind: 'file', fileName, text }.");
    }
    const service = yield* BrowserCookieImport;
    return yield* answer(service.check(input.value));
  })),
);

const openFullDiskAccessRoute = HttpRouter.add(
  'POST',
  '/api/browser/cookie-import/open-full-disk-access',
  httpHandler(Effect.gen(function* () {
    const { rejection } = yield* guardedBody;
    if (rejection) return rejection;
    const service = yield* BrowserCookieImport;
    return yield* service.openFullDiskAccessSettings.pipe(
      Effect.map(() => HttpServerResponse.empty({ status: 204 })),
      Effect.catch((error: BrowserCookieImportError) => Effect.succeed(cookieImportErrorResponse(error))),
    );
  })),
);

const runRoute = HttpRouter.add(
  'POST',
  '/api/browser/cookie-import/:checkId/run',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    const target = decodeTarget(body.target);
    if (Option.isNone(target)) return badRequest("target must be { kind: 'existing', profileId } or { kind: 'new', name }.");
    const checkId = yield* checkIdParam;
    const service = yield* BrowserCookieImport;
    return yield* answer(service.run(checkId, target.value), 202);
  })),
);

const statusRoute = HttpRouter.add(
  'GET',
  '/api/browser/cookie-import/:checkId',
  httpHandler(Effect.gen(function* () {
    const checkId = yield* checkIdParam;
    const service = yield* BrowserCookieImport;
    return yield* answer(service.status(checkId));
  })),
);

export const browserCookieImportRouteLayer = Layer.mergeAll(
  listSourcesRoute,
  checkRoute,
  openFullDiskAccessRoute,
  runRoute,
  statusRoute,
);
