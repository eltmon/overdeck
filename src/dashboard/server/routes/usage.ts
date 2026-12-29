/**
 * Usage page data (PAN-6056 FR-9, FR-10, FR-11).
 *
 *   GET /api/usage/spend?period=today|24h|7d|30d|90d&providers=a,b&machines=self,<environmentId>
 *   GET /api/usage/window-issues?accountKeys=claude:native,claude:pool&since=<ISO>&limit=5
 *
 * The answers come from `services/usage-spend.ts` (the usage ledger and the
 * rollup folds). A `machines` list naming linked machines merges their answers
 * (`services/usage-fleet.ts`) and adds `coverage`; the default is this machine
 * only. That fan-out is refused (403) for a linked machine's channel and for
 * callers the dashboard does not authenticate, as the fleet routes are, and
 * needs an `admin` credential (PAN-6288): the route's own scope, `read:costs`,
 * covers this machine only. Building this layer starts the ledger's first full scan so the first
 * page open does not wait for it.
 */
import { Data, Effect, Layer, Option } from 'effect';
import { HttpRouter, HttpServerRequest } from 'effect/unstable/http';

import { scopeSatisfies } from '../../../lib/access-tokens.js';
import { isUsagePeriod } from '../../../lib/costs/usage-rollup-totals.js';
import { channelOfRequest } from '../channel-peer.js';
import { jsonResponse } from '../http-helpers.js';
import { readFleetSpend } from '../services/usage-fleet.js';
import { getUsageLedger } from '../services/shared-usage-ledger.js';
import { buildUsageSpend, buildWindowIssues } from '../services/usage-spend.js';
import { credentialScopes, rejectUnauthorizedDashboardRequest, resolveRequestCredential } from './dashboard-auth.js';
import { httpHandler } from './http-handler.js';
import { refuseFleetRequest } from './machines-fleet.js';

export const PERIOD_ERROR = 'period must be today, 24h, 7d, 30d or 90d';

/** Reading the usage ledger or a linked machine failed. */
class UsageReadError extends Data.TaggedError('UsageReadError')<{
  readonly message: string;
  readonly cause: unknown;
}> {}

const usageReadError = (cause: unknown) => new UsageReadError({ message: cause instanceof Error ? cause.message : String(cause), cause });

function queryParams(request: HttpServerRequest.HttpServerRequest): URLSearchParams {
  const url = HttpServerRequest.toURL(request);
  return Option.isSome(url) ? url.value.searchParams : new URLSearchParams();
}

const listParam = (value: string | null): string[] =>
  (value ?? '').split(',').map((part) => part.trim()).filter(Boolean);

const getUsageSpendRoute = HttpRouter.add(
  'GET',
  '/api/usage/spend',
  httpHandler(Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest;
    const params = queryParams(request);
    const period = params.get('period') ?? '30d';
    if (!isUsagePeriod(period)) return jsonResponse({ error: PERIOD_ERROR }, { status: 400 });
    const providers = listParam(params.get('providers'));
    const peers = listParam(params.get('machines')).filter((id) => id !== 'self');
    // Fanning out to linked machines acts as the operator, so it follows the fleet routes' rule:
    // a linked machine (or any non-dashboard credential) may read this machine's spend, not its links'.
    if (peers.length > 0) {
      const refused = refuseFleetRequest(channelOfRequest(request) !== null, () => rejectUnauthorizedDashboardRequest(request));
      if (refused) return refused;
      // PAN-6288: the route's own scope is read:costs, which covers this machine only.
      const credential = resolveRequestCredential(request);
      if (!credential || !scopeSatisfies(credentialScopes(credential), 'admin')) {
        return jsonResponse({ error: 'insufficient_scope', missingScope: 'admin' }, { status: 403 });
      }
    }
    return yield* Effect.tryPromise({
      try: async () => {
        const self = await buildUsageSpend(period, providers);
        if (peers.length === 0) return jsonResponse(self);
        const { merged, coverage } = await readFleetSpend(self, period, providers, peers);
        return jsonResponse({ ...merged, coverage });
      },
      catch: usageReadError,
    });
  })),
);

const getWindowIssuesRoute = HttpRouter.add(
  'GET',
  '/api/usage/window-issues',
  httpHandler(Effect.gen(function* () {
    const params = queryParams(yield* HttpServerRequest.HttpServerRequest);
    const accountKeys = listParam(params.get('accountKeys'));
    const sinceMs = Date.parse(params.get('since') ?? '');
    if (accountKeys.length === 0) return jsonResponse({ error: 'accountKeys is required' }, { status: 400 });
    if (!Number.isFinite(sinceMs)) return jsonResponse({ error: 'since must be an ISO timestamp' }, { status: 400 });
    const limitParam = Number.parseInt(params.get('limit') ?? '5', 10);
    const limit = Number.isFinite(limitParam) && limitParam > 0 ? Math.min(limitParam, 50) : 5;
    return yield* Effect.tryPromise({
      try: async () => jsonResponse(await buildWindowIssues(accountKeys, sinceMs, limit)),
      catch: usageReadError,
    });
  })),
);

/** Starts the ledger's first full scan when the router is built. */
const warmLedger = Layer.effectDiscard(Effect.sync(() => {
  void getUsageLedger().catchUp().catch(() => undefined);
}));

export const usageRouteLayer = Layer.mergeAll(getUsageSpendRoute, getWindowIssuesRoute, warmLedger);
