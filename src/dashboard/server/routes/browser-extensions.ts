/**
 * Browser-extension routes (PAN-6048, P12 of the browser epic PAN-6035, PRD §5.14).
 *
 * Thin routes over the `BrowserExtensions` service (src/lib/browser/extensions/service.ts). Every
 * route is `admin` in route-scopes.ts and every mutation calls the dashboard mutation guard first.
 * People approve, agents never do (D-11): install, turning on, the switch, applying an update and
 * Reload from folder answer 403 `agent_refused` to a request that carries `x-overdeck-browser-agent`
 * or an agent token.
 *
 *   GET    /api/browser/extensions                                   → BrowserExtensionList
 *   PUT    /api/browser/extensions/settings                          { enabled } → status; 409 policy_denied
 *   POST   /api/browser/extensions/preview                           { webstore } | { folder } → preview
 *   POST   /api/browser/extensions                                   { previewId, profileId } → 201 view
 *   DELETE /api/browser/extensions/:extensionId                      → 204
 *   POST   /api/browser/extensions/:extensionId/reload               { fromFolder? } → view
 *   PUT    /api/browser/extensions/:extensionId/profiles/:profileId  { enabled?, pinned? } → view
 *   POST   /api/browser/extensions/:extensionId/update               → view; 409 request_not_pending
 *   POST   /api/browser/extensions/:extensionId/options              { tabId } → 201 tab snapshot
 *   GET    /api/browser/extensions/:extensionId/icon                 ?size= | ?path= → raster image; 404
 *   POST   /api/browser/extensions/check-updates                     → { checked, held, updated }
 *
 * Errors: `{ error: <BrowserExtensionFailure>, message }` with 400 (invalid_input), 403
 * (agent_refused), 404 (not_found), 409 (state conflicts), 422 (a package Overdeck refuses) or 502
 * (the Chrome Web Store).
 */
import { readFile, stat } from 'node:fs/promises';
import { extname } from 'node:path';

import type { BrowserExtensionFailure } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';

import { BROWSER_AGENT_HEADER } from '../../../lib/browser/agent-caller.js';
import { BrowserExtensionError } from '../../../lib/browser/extensions/errors.js';
import { resolveInsideExtensionDirectory } from '../../../lib/browser/extensions/manifest.js';
import { BrowserExtensions } from '../../../lib/browser/extensions/service.js';
import { jsonResponse } from '../http-helpers.js';
import { badRequest, guardedBody } from './browser.js';
import { resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const STATUS_BY_CODE: Partial<Record<BrowserExtensionFailure, number>> = {
  invalid_input: 400,
  agent_refused: 403,
  not_found: 404,
  already_installed: 409,
  limit_reached: 409,
  profile_ineligible: 409,
  policy_denied: 409,
  request_not_pending: 409,
  extensions_off: 409,
  extension_page: 409,
  download_failed: 502,
  store_unavailable: 502,
};

/** Maps an extension error to its HTTP answer. */
export function extensionErrorResponse(error: BrowserExtensionError) {
  return jsonResponse({ error: error.code, message: error.message }, { status: STATUS_BY_CODE[error.code] ?? 422 });
}

const answer = <A, R>(effect: Effect.Effect<A, BrowserExtensionError, R>, status = 200) =>
  effect.pipe(
    Effect.map((value) => jsonResponse(value, { status })),
    Effect.catch((error: BrowserExtensionError) => Effect.succeed(extensionErrorResponse(error))),
  );

/** D-11: a request made for an agent; such requests may not install, turn on or approve. */
const agentRefusal = Effect.gen(function* () {
  const request = yield* HttpServerRequest.HttpServerRequest;
  const credential = resolveRequestCredential(request);
  const forAgent = Boolean(request.headers[BROWSER_AGENT_HEADER]) || (credential?.kind === 'token' && credential.agentId !== undefined);
  return forAgent ? extensionErrorResponse(new BrowserExtensionError('agent_refused')) : null;
});

const param = (name: string) => Effect.map(HttpRouter.params, (params) => params[name] ?? '');

const listRoute = HttpRouter.add(
  'GET',
  '/api/browser/extensions',
  httpHandler(Effect.gen(function* () {
    const service = yield* BrowserExtensions;
    return yield* answer(service.list());
  })),
);

const settingsRoute = HttpRouter.add(
  'PUT',
  '/api/browser/extensions/settings',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    const refused = yield* agentRefusal;
    if (refused) return refused;
    if (typeof body.enabled !== 'boolean') return badRequest('Send { enabled: true } or { enabled: false }.');
    const service = yield* BrowserExtensions;
    return yield* answer(service.setSwitch(body.enabled));
  })),
);

const previewRoute = HttpRouter.add(
  'POST',
  '/api/browser/extensions/preview',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    const refused = yield* agentRefusal;
    if (refused) return refused;
    const input =
      typeof body.webstore === 'string' ? { webstore: body.webstore } : typeof body.folder === 'string' ? { folder: body.folder } : null;
    if (input === null) return badRequest('Send { webstore: <link or id> } or { folder: <absolute path> }.');
    const service = yield* BrowserExtensions;
    return yield* answer(service.preview(input));
  })),
);

const installRoute = HttpRouter.add(
  'POST',
  '/api/browser/extensions',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    const refused = yield* agentRefusal;
    if (refused) return refused;
    if (typeof body.previewId !== 'string' || typeof body.profileId !== 'string' || body.profileId === '') {
      return badRequest('Send { previewId, profileId }.');
    }
    const service = yield* BrowserExtensions;
    return yield* answer(service.install(body.previewId, body.profileId), 201);
  })),
);

const removeRoute = HttpRouter.add(
  'DELETE',
  '/api/browser/extensions/:extensionId',
  httpHandler(Effect.gen(function* () {
    const { rejection } = yield* guardedBody;
    if (rejection) return rejection;
    const extensionId = yield* param('extensionId');
    const service = yield* BrowserExtensions;
    return yield* service.remove(extensionId).pipe(
      Effect.map(() => HttpServerResponse.empty({ status: 204 })),
      Effect.catch((error: BrowserExtensionError) => Effect.succeed(extensionErrorResponse(error))),
    );
  })),
);

const reloadRoute = HttpRouter.add(
  'POST',
  '/api/browser/extensions/:extensionId/reload',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    if (body.fromFolder !== undefined && typeof body.fromFolder !== 'boolean') return badRequest('fromFolder must be true or false.');
    const fromFolder = body.fromFolder === true;
    if (fromFolder) {
      const refused = yield* agentRefusal;
      if (refused) return refused;
    }
    const extensionId = yield* param('extensionId');
    const service = yield* BrowserExtensions;
    return yield* answer(service.reload(extensionId, fromFolder));
  })),
);

const profileStateRoute = HttpRouter.add(
  'PUT',
  '/api/browser/extensions/:extensionId/profiles/:profileId',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    const enabled = body.enabled;
    const pinned = body.pinned;
    if ((enabled !== undefined && typeof enabled !== 'boolean') || (pinned !== undefined && typeof pinned !== 'boolean') || (enabled === undefined && pinned === undefined)) {
      return badRequest('Send { enabled?, pinned? } with at least one boolean.');
    }
    if (enabled === true) {
      const refused = yield* agentRefusal;
      if (refused) return refused;
    }
    const extensionId = yield* param('extensionId');
    const profileId = yield* param('profileId');
    const service = yield* BrowserExtensions;
    return yield* answer(
      service.setProfileState(extensionId, profileId, {
        ...(typeof enabled === 'boolean' ? { enabled } : {}),
        ...(typeof pinned === 'boolean' ? { pinned } : {}),
      }),
    );
  })),
);

const updateRoute = HttpRouter.add(
  'POST',
  '/api/browser/extensions/:extensionId/update',
  httpHandler(Effect.gen(function* () {
    const { rejection } = yield* guardedBody;
    if (rejection) return rejection;
    const refused = yield* agentRefusal;
    if (refused) return refused;
    const extensionId = yield* param('extensionId');
    const service = yield* BrowserExtensions;
    return yield* answer(service.applyHeldUpdate(extensionId));
  })),
);

const optionsRoute = HttpRouter.add(
  'POST',
  '/api/browser/extensions/:extensionId/options',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    if (typeof body.tabId !== 'string' || body.tabId === '') return badRequest('Send { tabId }.');
    const extensionId = yield* param('extensionId');
    const service = yield* BrowserExtensions;
    return yield* answer(service.openOptions(extensionId, body.tabId), 201);
  })),
);

const RASTER_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
};
const ICON_MAX_BYTES = 1024 * 1024;
const notFound = () => jsonResponse({ error: 'not_found', message: 'No such icon.' }, { status: 404 });

const iconRoute = HttpRouter.add(
  'GET',
  '/api/browser/extensions/:extensionId/icon',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const query = new URL(request.url, 'http://localhost').searchParams;
    const extensionId = yield* param('extensionId');
    const service = yield* BrowserExtensions;
    const located = yield* service.icon(extensionId, { size: query.get('size'), path: query.get('path') }).pipe(Effect.orElseSucceed(() => null));
    if (located === null) return notFound();
    const file = resolveInsideExtensionDirectory(located.directory, located.path);
    const contentType = file === null ? undefined : RASTER_TYPES[extname(file).toLowerCase()];
    if (file === null || contentType === undefined) return notFound();
    const bytes = yield* Effect.promise(async () => {
      const info = await stat(file).catch(() => null);
      return info?.isFile() && info.size <= ICON_MAX_BYTES ? readFile(file) : null;
    });
    if (bytes === null) return notFound();
    return HttpServerResponse.uint8Array(new Uint8Array(bytes), {
      contentType,
      headers: { 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'none'", 'Cache-Control': 'private, max-age=300' },
    });
  })),
);

const checkUpdatesRoute = HttpRouter.add(
  'POST',
  '/api/browser/extensions/check-updates',
  httpHandler(Effect.gen(function* () {
    const { rejection } = yield* guardedBody;
    if (rejection) return rejection;
    const service = yield* BrowserExtensions;
    return yield* answer(service.checkUpdates());
  })),
);

export const browserExtensionsRouteLayer = Layer.mergeAll(
  listRoute,
  settingsRoute,
  previewRoute,
  checkUpdatesRoute,
  installRoute,
  removeRoute,
  reloadRoute,
  profileStateRoute,
  updateRoute,
  optionsRoute,
  iconRoute,
);
