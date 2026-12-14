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
 * Each handler calls the per-route dashboard guard before any read, because
 * the remote request gate lets loopback peers through without a credential and
 * the route-scope table alone would not stop them (the PAN-6515 pattern). A
 * failed read logs only `[delivery-metrics] read failed for <projectKey>`,
 * never the cause's message.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest, HttpServerResponse } from 'effect/unstable/http';
import { DELIVERY_WINDOW_DAYS, type DeliveryMetricsResponse, type DeliveryWindowDays } from '@overdeck/contracts';

import { buildDeliveryAttempts } from '../services/delivery-attempts.js';
import { jsonResponse } from '../http-helpers.js';
import { rejectUnauthorizedDashboardRequest } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';

const PROJECT_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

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

export const deliveryMetricsRouteLayer = Layer.mergeAll(deliveryMetricsReadRoute);
