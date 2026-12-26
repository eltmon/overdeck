/**
 * PAN-4264: `GET /api/github-quota` — the GitHub quota snapshot, identical to
 * the read model's `githubQuota` (both come from the publisher).
 *
 * Asking for it is what makes the dashboard ask GitHub for limits the last
 * hour's calls did not show (PAN-7396). The answer does not wait for that: the
 * publisher sends the new numbers to every page.
 */
import { Effect, Layer } from 'effect';
import { HttpRouter } from 'effect/unstable/http';
import { jsonResponse } from '../http-helpers.js';
import { refreshStaleRateLimits } from '../../../lib/github-quota/sampler.js';
import { httpHandler } from './http-handler.js';
import { refreshGitHubQuotaSnapshot } from '../services/github-quota.js';

const getGitHubQuotaRoute = HttpRouter.add(
  'GET',
  '/api/github-quota',
  httpHandler(
    Effect.gen(function* () {
      void refreshStaleRateLimits().then(() => refreshGitHubQuotaSnapshot()).catch(() => undefined);
      const snapshot = yield* Effect.promise(() => refreshGitHubQuotaSnapshot());
      return jsonResponse(snapshot);
    }),
  ),
);

export const githubQuotaRouteLayer = Layer.mergeAll(getGitHubQuotaRoute);
