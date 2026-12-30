/**
 * PAN-7651: `GET /api/connection-breaks` (`read:conversations`), the sessions
 * whose connection to Claude broke. A page with a live event stream gets them
 * with the feeds of Needs you; the phone page at `/m` has none and asks here.
 */
import { Effect } from 'effect';
import { HttpRouter } from 'effect/unstable/http';

import { jsonResponse } from '../http-helpers.js';
import { getConnectionBreakSnapshot } from '../services/connection-break.js';
import { httpHandler } from './http-handler.js';

export const connectionBreaksRouteLayer = HttpRouter.add(
  'GET',
  '/api/connection-breaks',
  httpHandler(Effect.sync(() => jsonResponse(getConnectionBreakSnapshot()))),
);
