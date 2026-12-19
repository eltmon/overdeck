/**
 * Activity feed routes (PAN-6732). Registered through metricsRouteLayer, beside the other
 * /api/activity routes.
 *
 *   GET /api/activity/feed?project=<key>   the feed rows; grouping and sections happen in the client
 *   GET /api/issues/:id/activity           one issue's history over the event store's retention
 */
import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import {
  ACTIVITY_FEED_EVENT_TYPES,
  buildIssueTimeline,
  type ActivityFeedResponse,
  type IssueActivityResponse,
} from '@overdeck/contracts';

import { parseIssueId } from '../../../lib/issue-id.js';
import type { StoredEvent } from '../event-store.js';
import { jsonResponse } from '../http-helpers.js';
import { activityFeedRows, ALL_ROWS, yieldToEventLoop } from '../services/activity-feed-projection.js';
import { cachedIssueTitle } from '../services/cached-issue-title.js';
import { EventStoreService } from '../services/domain-services.js';
import { httpHandler } from './http-handler.js';

const getActivityFeedRoute = HttpRouter.add(
  'GET',
  '/api/activity/feed',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const url = HttpServerRequest.toURL(request);
    const project = Option.isSome(url) ? url.value.searchParams.get('project')?.trim() : undefined;
    const rows = yield* Effect.promise(() => activityFeedRows());
    const body: ActivityFeedResponse = {
      rows: project ? rows.filter((row) => row.kind === 'issue' && row.projectKey === project) : rows,
    };
    return jsonResponse(body);
  })),
);

const getIssueActivityRoute = HttpRouter.add(
  'GET',
  '/api/issues/:id/activity',
  httpHandler(Effect.gen(function* () {
    const params = yield* HttpRouter.params;
    const issueId = (params['id'] ?? '').toUpperCase();
    if (!parseIssueId(issueId)) return jsonResponse({ error: 'Not an issue id' }, { status: 400 });

    const eventStore = yield* EventStoreService;
    const events: StoredEvent[] = [];
    for (const type of ACTIVITY_FEED_EVENT_TYPES) {
      // Since 0: everything the store retains (7 days). Issue ids are stored upper-case.
      events.push(...(yield* eventStore.queryByTypeSince(type, 0, {
        limit: ALL_ROWS,
        payloadEquals: { path: '$.issueId', value: issueId },
      })));
      yield* Effect.promise(yieldToEventLoop);
    }
    events.sort((a, b) => a.sequence - b.sequence);
    const body: IssueActivityResponse = {
      issueId,
      title: cachedIssueTitle(issueId) ?? null,
      ...buildIssueTimeline(issueId, events),
    };
    return jsonResponse(body);
  })),
);

export const activityFeedRouteLayer = Layer.mergeAll(getActivityFeedRoute, getIssueActivityRoute);
