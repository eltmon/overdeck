/**
 * PAN-6054: subscription plan usage (Claude, Codex).
 *
 * - `GET /api/plan-usage` (`read:state`): the plan-usage service's snapshot,
 *   the same email-free one the read model's `planUsage` carries (D-16: the
 *   service publishes only a redacted snapshot; `redactSnapshotEmails` here is
 *   a second guard). Records client interest, which keeps the poller out of
 *   idle, unless the query has `passive=1` (PAN-6058: another machine's
 *   on-demand read must not keep this poller awake). Before the service
 *   has published (a peer dashboard) it answers 200 with no providers.
 * - `POST /api/plan-usage/refresh` (`operate`): refresh now (each source at
 *   most once per 60 s) and answer with the snapshot, waiting at most 20 s.
 *   With `?opened=1`, which a page sends when it opens, a source read in the
 *   last 5 minutes is not read again (PAN-7177).
 *   It also starts a Codex reset-credits read (PAN-6058, at most once per
 *   5 minutes) without waiting for it.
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
import { CODEX_RESET_CREDITS_MAX_AGE_MS, refreshCodexResetCredits } from '../services/plan-usage-reset-credits.js';
import { httpHandler } from './http-handler.js';
import { hasInternalToken, validateOrigin, type HeaderMap } from './origin-validation.js';
import { withNetworkLane } from '../../../lib/network/network-call.js';
import { isLowData } from '../../../lib/network/data-mode.js';

/** The longest a refresh request waits before answering with the current snapshot. */
export const PLAN_USAGE_REFRESH_WAIT_MS = 20_000;
/** PAN-7177: a page that opens is content with a read this old; the refresh button asks for a newer one. */
const PLAN_USAGE_OPENED_MIN_MS = 5 * 60_000;

function served(snapshot: PlanUsageSnapshot | null): PlanUsageSnapshot {
  if (snapshot === null) {
    return { generatedAt: new Date().toISOString(), refreshMinutes: 5, claudePolling: true, providers: [] };
  }
  return redactSnapshotEmails(snapshot);
}

async function refreshBounded(opened: boolean): Promise<PlanUsageSnapshot | null> {
  let handle: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<null>((resolve) => {
    handle = setTimeout(() => resolve(null), PLAN_USAGE_REFRESH_WAIT_MS);
  });
  try {
    // PAN-7396: a page that opens sends this by itself, so it waits in low-data mode; the refresh button does not.
    const read = opened
      ? withNetworkLane('background', () => refreshPlanUsage({ manual: true, minAgeMs: PLAN_USAGE_OPENED_MIN_MS }))
      : refreshPlanUsage({ manual: true });
    const refreshed = await Promise.race([read, timeout]);
    return refreshed ?? getPlanUsageSnapshot();
  } finally {
    clearTimeout(handle);
  }
}

const getPlanUsageRoute = HttpRouter.add(
  'GET',
  '/api/plan-usage',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    if (new URL(request.url, 'http://localhost').searchParams.get('passive') !== '1') notePlanUsageInterest();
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
    // PAN-6058: keep Codex reset credits at most 5 minutes old; the response does not wait for them.
    const opened = new URL(request.url, 'http://localhost').searchParams.get('opened') === '1';
    if (!opened || !isLowData()) void refreshCodexResetCredits({ maxAgeMs: CODEX_RESET_CREDITS_MAX_AGE_MS });
    const snapshot = yield* Effect.promise(() => refreshBounded(opened));
    return jsonResponse(served(snapshot));
  })),
);

const getPlanUsageEmailsRoute = HttpRouter.add(
  'GET',
  '/api/plan-usage/emails',
  httpHandler(Effect.sync(() => jsonResponse({ emails: getPlanUsageAccountEmails() }))),
);

export const planUsageRouteLayer = Layer.mergeAll(getPlanUsageRoute, refreshPlanUsageRoute, getPlanUsageEmailsRoute);
