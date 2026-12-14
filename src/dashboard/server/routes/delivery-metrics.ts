/**
 * PAN-6519: the delivery metrics routes Work → Analytics reads.
 *
 * `GET /api/projects/:projectKey/delivery-metrics?days=7|30|90` (scope
 * `read:costs`, D-12) answers one project's delivery attempts, built by
 * `services/delivery-attempts.ts`. The dashboard folds them
 * (`deriveDeliveryMetrics` in `components/factory-metrics.tsx`); "All
 * projects" is one request per registered project, so a project's rows never
 * come from another project's request.
 *
 * `POST /api/projects/:projectKey/delivery-metrics/review-activity` with JSON
 * `{ "issueId": "PAN-1" }` (scope `approve`, so an agent token can never add
 * human review minutes) records one `review-minute` delivery fact for this
 * minute and answers `{ recorded }` (`false`: the minute was already
 * recorded). The issue must resolve to the project (`404 not-in-project`).
 *
 * Each handler calls the per-route dashboard guard before any read, because
 * the remote request gate lets loopback peers through without a credential and
 * the route-scope table alone would not stop them (the PAN-6515 pattern). A
 * failed read logs only `[delivery-metrics] read failed for <projectKey>`,
 * never the cause's message.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { DELIVERY_WINDOW_DAYS, type DeliveryMetricsResponse, type DeliveryWindowDays } from '@overdeck/contracts';

import { recordDeliveryFact } from '../../../lib/cloister/delivery-facts.js';
import { getProjectSync, resolveProjectFromIssueSync } from '../../../lib/projects.js';
import { buildDeliveryAttempts } from '../services/delivery-attempts.js';
import { jsonResponse } from '../http-helpers.js';
import { rejectUnauthorizedDashboardRequest, rejectUnsafeDashboardMutationRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const PROJECT_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ISSUE_ID_PATTERN = /^[A-Z][A-Z0-9]{0,31}-\d{1,9}$/;

export interface DeliveryMetricsRouteDeps {
  /** The per-route dashboard guard, run before any read; the route passes the real one. */
  authorize(): HttpServerResponse.HttpServerResponse | null;
  build(projectKey: string, days: DeliveryWindowDays): Promise<DeliveryMetricsResponse | null>;
}

const defaultDeps: DeliveryMetricsRouteDeps = {
  authorize: () => null,
  build: (projectKey, days) => Effect.runPromise(buildDeliveryAttempts(projectKey, days)),
};

/** `7`, `30` or `90`; anything else is null. A missing value means 30. */
export function parseDeliveryDays(value: string | null): DeliveryWindowDays | null {
  if (value === null || value === '') return 30;
  const days = Number(value);
  return (DELIVERY_WINDOW_DAYS as readonly number[]).includes(days) && String(days) === value ? (days as DeliveryWindowDays) : null;
}

export async function handleDeliveryMetricsRead(
  projectKey: string,
  daysParam: string | null,
  overrides: Partial<DeliveryMetricsRouteDeps> = {},
): Promise<HttpServerResponse.HttpServerResponse> {
  const deps = { ...defaultDeps, ...overrides };
  const authError = deps.authorize();
  if (authError) return authError;
  const days = parseDeliveryDays(daysParam);
  if (days === null) return jsonResponse({ error: 'invalid-days' }, { status: 400 });
  if (!PROJECT_KEY_PATTERN.test(projectKey)) return jsonResponse({ error: 'unknown-project' }, { status: 404 });
  try {
    const response = await deps.build(projectKey, days);
    if (!response) return jsonResponse({ error: 'unknown-project' }, { status: 404 });
    return jsonResponse(response);
  } catch {
    console.error(`[delivery-metrics] read failed for ${projectKey}`);
    return jsonResponse({ error: 'delivery-metrics-unavailable' }, { status: 500 });
  }
}

const deliveryMetricsReadRoute = HttpRouter.add(
  'GET',
  '/api/projects/:projectKey/delivery-metrics',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      const days = new URL(request.url, 'http://local').searchParams.get('days');
      return yield* Effect.promise(() =>
        handleDeliveryMetricsRead(params['projectKey'] ?? '', days, {
          authorize: () => rejectUnauthorizedDashboardRequest(request),
        }),
      );
    }),
  ),
);

export interface ReviewActivityRouteDeps {
  /** The mutation guard (credential, content type, origin and CSRF), run before anything else. */
  authorize(): HttpServerResponse.HttpServerResponse | null;
  projectExists(projectKey: string): boolean;
  projectOfIssue(issueId: string): string | null;
  /** Record one review minute; true when a row was inserted. */
  record(issueId: string, at: number): boolean;
  now(): number;
}

const defaultActivityDeps: ReviewActivityRouteDeps = {
  authorize: () => null,
  projectExists: (projectKey) => getProjectSync(projectKey) !== null,
  projectOfIssue: (issueId) => resolveProjectFromIssueSync(issueId)?.projectKey ?? null,
  record: (issueId, at) => recordDeliveryFact({ issueId, kind: 'review-minute', actor: 'operator', at }),
  now: () => Date.now(),
};

export async function handleReviewActivity(
  projectKey: string,
  body: unknown,
  overrides: Partial<ReviewActivityRouteDeps> = {},
): Promise<HttpServerResponse.HttpServerResponse> {
  const deps = { ...defaultActivityDeps, ...overrides };
  const authError = deps.authorize();
  if (authError) return authError;
  if (!PROJECT_KEY_PATTERN.test(projectKey) || !deps.projectExists(projectKey)) {
    return jsonResponse({ error: 'unknown-project' }, { status: 404 });
  }
  const raw = body !== null && typeof body === 'object' ? (body as Record<string, unknown>)['issueId'] : undefined;
  const issueId = typeof raw === 'string' ? raw.trim().toUpperCase() : '';
  if (!ISSUE_ID_PATTERN.test(issueId)) return jsonResponse({ error: 'invalid-issue' }, { status: 400 });
  if (deps.projectOfIssue(issueId) !== projectKey) return jsonResponse({ error: 'not-in-project' }, { status: 404 });
  return jsonResponse({ recorded: deps.record(issueId, deps.now()) });
}

const reviewActivityRoute = HttpRouter.add(
  'POST',
  '/api/projects/:projectKey/delivery-metrics/review-activity',
  httpHandler(
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const params = yield* HttpRouter.params;
      const authError = rejectUnsafeDashboardMutationRequest(request);
      if (authError) return authError;
      const text = yield* request.text.pipe(Effect.orElseSucceed(() => ''));
      let body: unknown = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      return yield* Effect.promise(() => handleReviewActivity(params['projectKey'] ?? '', body));
    }),
  ),
);

export const deliveryMetricsRouteLayer = Layer.mergeAll(deliveryMetricsReadRoute, reviewActivityRoute);
