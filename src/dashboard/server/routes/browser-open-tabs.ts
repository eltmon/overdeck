/**
 * PAN-7711: the open browser tabs of all owners. Scope `admin`, and no phone, agent or linked
 * machine gets it: the answer names the tabs of other people's work (D-8).
 *
 *   GET /api/browser/open-tabs   → BrowserOpenTabs; not a view of any tab, unlike GET /api/browser/tabs/:tabId
 */
import { Effect } from 'effect';
import { HttpRouter } from 'effect/unstable/http';

import { ServerBrowser } from '../../../lib/browser/server-browser.js';
import { jsonResponse } from '../http-helpers.js';
import { httpHandler } from './http-handler.js';

export const browserOpenTabsRouteLayer = HttpRouter.add(
  'GET',
  '/api/browser/open-tabs',
  httpHandler(Effect.gen(function* () {
    return jsonResponse(yield* (yield* ServerBrowser).openTabs);
  })),
);
