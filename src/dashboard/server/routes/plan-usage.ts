/**
 * PAN-6054: subscription plan usage (Claude, Codex).
 *
 * - `GET /api/plan-usage` (`read:state`): the plan-usage service's snapshot,
 *   the same one the read model's `planUsage` carries, with every account
 *   email set to null (D-16: `read:state` tokens include paired phones and
 *   connectors; full emails travel only on the admin read model). Records
 *   client interest, which keeps the poller out of idle. Before the service
 *   has published (a peer dashboard) it answers 200 with no providers.
 * - `POST /api/plan-usage/refresh` (`operate`): refresh now (each source at
 *   most once per 60 s) and answer with the snapshot, waiting at most 20 s.
 * - `GET /api/plan-usage/emails` (`admin`: deliberately not in ROUTE_SCOPES,
 *   so the unlisted-route default applies): `{ emails }`, each account's email
 *   by its redacted key, for the drill-in's reveal-on-click. Nothing else
 *   carries an email: the published snapshot, the read model and its events
 *   are email-free.
 *
 * Modeled on `routes/github-quota.ts` (PAN-4264).
 */
import type { PlanUsageSnapshot } from '@overdeck/contracts';
import { Effect, Layer } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { jsonResponse } from '../http-helpers.js';
import {
  getPlanUsageAccountEmails,
  getPlanUsageSnapshot,
  notePlanUsageInterest,
  redactSnapshotEmails,
  refreshPlanUsage,
} from '../services/plan-usage-service.js';
import { httpHandler } from './http-handler.js';
import { hasInternalToken, validateOrigin, type HeaderMap } from './origin-validation.js';

/** The longest a refresh request waits before answering with the current snapshot. */
export const PLAN_USAGE_REFRESH_WAIT_MS = 20_000;

function served(snapshot: PlanUsageSnapshot | null): PlanUsageSnapshot {
  if (snapshot === null) {
    return { generatedAt: new Date().toISOString(), refreshMinutes: 5, claudePolling: true, providers: [] };
  }
  return redactSnapshotEmails(snapshot);
}

async function refreshBounded(): Promise<PlanUsageSnapshot | null> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    handle = setTimeout(() => resolve(null), PLAN_USAGE_REFRESH_WAIT_MS);
  });
  try {
    const refreshed = await Promise.race([refreshPlanUsage({ manual: true }), timeout]);
    return refreshed ?? getPlanUsageSnapshot();
  } finally {
    clearTimeout(handle);
  }
}

const getPlanUsageRoute = HttpRouter.add(
  'GET',
  '/api/plan-usage',
  httpHandler(Effect.sync(() => {
    notePlanUsageInterest();
    return jsonResponse(served(getPlanUsageSnapshot()));
  })),
);

const refreshPlanUsageRoute = HttpRouter.add(
  'POST',
  '/api/plan-usage/refresh',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    // `pan usage --refresh` carries the internal token and no Origin; a browser must send a trusted Origin.
    if (!hasInternalToken(request.headers as HeaderMap)) {
      const originCheck = validateOrigin(request);
      if (!originCheck.ok) return jsonResponse({ error: originCheck.error }, { status: 403 });
    }
    notePlanUsageInterest();
    const snapshot = yield* Effect.promise(() => refreshBounded());
    return jsonResponse(served(snapshot));
  })),
);

const getPlanUsageEmailsRoute = HttpRouter.add(
  'GET',
  '/api/plan-usage/emails',
  httpHandler(Effect.sync(() => jsonResponse({ emails: getPlanUsageAccountEmails() }))),
);

export const planUsageRouteLayer = Layer.mergeAll(getPlanUsageRoute, refreshPlanUsageRoute, getPlanUsageEmailsRoute);
