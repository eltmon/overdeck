/**
 * PAN-7711: the open browser tabs of all owners. Scope `admin`, and no phone, agent or linked
 * machine gets it: the answer names the tabs of other people's work (D-8).
 *
 *   GET /api/browser/open-tabs   → BrowserOpenTabs; not a view of any tab, unlike GET /api/browser/tabs/:tabId
 *   POST /api/browser/open-tabs/close-finished { tabIds } → { closed, kept }; 1 to 64 ids. Each tab is checked
 *                                again: one that is in use, or whose work is open again, is kept.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter } from 'effect/unstable/http';

import { ServerBrowser } from '../../../lib/browser/server-browser.js';
import { jsonResponse } from '../http-helpers.js';
import { badRequest, guardedBody } from './browser.js';
import { httpHandler } from './http-handler.js';

const CLOSE_FINISHED_MAX = 64;

const listRoute = HttpRouter.add(
  'GET',
  '/api/browser/open-tabs',
  httpHandler(Effect.gen(function* () {
    return jsonResponse(yield* (yield* ServerBrowser).openTabs);
  })),
);

const closeFinishedRoute = HttpRouter.add(
  'POST',
  '/api/browser/open-tabs/close-finished',
  httpHandler(Effect.gen(function* () {
    const { rejection, body } = yield* guardedBody;
    if (rejection) return rejection;
    const { tabIds } = body;
    if (!Array.isArray(tabIds) || tabIds.length === 0 || tabIds.length > CLOSE_FINISHED_MAX || !tabIds.every((id): id is string => typeof id === 'string' && id !== '')) {
      return badRequest(`tabIds must hold 1 to ${CLOSE_FINISHED_MAX} tab ids.`);
    }
    return jsonResponse(yield* (yield* ServerBrowser).closeFinished(tabIds));
  })),
);

export const browserOpenTabsRouteLayer = Layer.mergeAll(listRoute, closeFinishedRoute);
