/**
 * Activity feed routes (PAN-6732). Registered through metricsRouteLayer, beside the other
 * /api/activity routes.
 *
 *   GET /api/activity/feed?project=<key>   the feed rows; grouping and sections happen in the client
 *   GET /api/issues/:id/activity           one issue's history over the event store's retention, and
 *                                          its review routes, which are kept for good (PAN-7867)
 */
import { Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';
import {
  ACTIVITY_FEED_EVENT_TYPES,
  buildIssueTimeline,
  type ActivityFeedResponse,
  type IssueActivityResponse,
  type IssueTimelineItem,
} from '@overdeck/contracts';

import { describeReviewRoute } from '../../../lib/cloister/review-route.js';
import { listReviewRoutes } from '../../../lib/cloister/review-route-records.js';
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

/** PAN-7867: a line for each recorded review route of the issue, and one for its verdict. */
function reviewRouteItems(issueId: string): IssueTimelineItem[] {
  const line = (id: string, at: number, text: string): IssueTimelineItem =>
    ({ id, at: new Date(at).toISOString(), kind: 'activity', stage: null, text, details: null, level: 'info', source: 'review', link: null });
  try {
    return listReviewRoutes(issueId).flatMap((view) => {
      const { decision, outcome } = describeReviewRoute(view);
      const id = `review-route:${view.id}`;
      return [
        line(id, view.decidedAt, decision),
        ...(view.outcome && outcome ? [line(`${id}:outcome`, view.outcome.verdictAt, outcome)] : []),
      ];
    });
  } catch (error) {
    console.warn(`[activity-feed] ${issueId}: the review routes could not be read:`, error);
    return [];
  }
}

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
    const { trail, items } = buildIssueTimeline(issueId, events);
    const body: IssueActivityResponse = {
      issueId,
      title: cachedIssueTitle(issueId) ?? null,
      trail,
      items: [...items, ...reviewRouteItems(issueId)].sort((a, b) => Date.parse(b.at) - Date.parse(a.at)),
    };
    return jsonResponse(body);
  })),
);

export const activityFeedRouteLayer = Layer.mergeAll(getActivityFeedRoute, getIssueActivityRoute);
