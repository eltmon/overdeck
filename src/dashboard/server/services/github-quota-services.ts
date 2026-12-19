/**
 * GitHub quota services started at dashboard boot (PAN-4264), moved out of main.ts so it
 * has room for the browser host's shutdown (PAN-6037, PRD §5.11).
 *
 * Samples GitHub /rate_limit into the quota ledger (boot +2 min, then every 5 min), keeps
 * PR webhook freshness, publishes the quota snapshot to the read model every 30 s when it
 * changes, and records the hourly github_quota_sample and throttled github_rate_limited
 * telemetry. It also runs the GitHub state store (PAN-6698). A peer dashboard starts only the webhook freshness (its own peer guard) and
 * the rate-limited telemetry, as before.
 */
import { startGitHubQuotaSampler } from '../../../lib/github-quota/sampler.js';
import { registerGitHubRateLimitedTelemetry, startGitHubQuotaTelemetry } from '../../../lib/telemetry/github-quota-telemetry.js';
import { startGitHubQuotaPublisher } from './github-quota.js';
import { startGitHubStateService } from './github-state-service.js';
import { startPrWebhookFreshness } from './pr-webhook-freshness.js';

/** Starts the services; returns one stop for all of them. */
export function startGitHubQuotaServices(options: { readonly isPeerDashboard: boolean }): () => void {
  const { isPeerDashboard } = options;
  const stops = [
    isPeerDashboard ? () => undefined : startGitHubQuotaSampler(),
    startPrWebhookFreshness({ isPeerDashboard }),
    isPeerDashboard ? () => undefined : startGitHubQuotaPublisher(),
    isPeerDashboard ? () => undefined : startGitHubQuotaTelemetry(),
    registerGitHubRateLimitedTelemetry(),
    startGitHubStateService({ isPeerDashboard }),
  ];
  return () => {
    for (const stop of stops) stop();
  };
}
