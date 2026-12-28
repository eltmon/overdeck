/**
 * GitHub quota services started at dashboard boot (PAN-4264), moved out of main.ts so it
 * has room for the browser host's shutdown (PAN-6037, PRD §5.11).
 *
 * Keeps PR webhook freshness, publishes the quota snapshot to the read model every 30 s when it
 * changes, and records the hourly github_quota_sample and throttled github_rate_limited
 * telemetry. From here on the server sends plain `gh api` reads itself (PAN-5972). It also runs the GitHub state store (PAN-6698) and
 * keeps the connections to GitHub, which the Deacon and the verification workers use too (PAN-7439). A peer dashboard starts only the webhook freshness (its own peer guard) and
 * the rate-limited telemetry, as before.
 */
import { startGitHubConnection } from '../../../lib/github-quota/connection.js';
import { startEventRecords } from '../../../lib/github-quota/event-record.js';
import { answerGhApiReadsInProcess } from '../../../lib/github-quota/run-gh.js';
import { registerGitHubRateLimitedTelemetry, startGitHubQuotaTelemetry } from '../../../lib/telemetry/github-quota-telemetry.js';
import { startGitHubSocket } from '../github-socket.js';
import { lookAtCheckPlans } from './check-plan-log.js';
import { startGitHubQuotaPublisher } from './github-quota.js';
import { startGitHubStateService } from './github-state-service.js';
import { startOpenProjectPulse } from './open-project-pulse.js';
import { startPrStateFreshness } from './pr-state-freshness.js';
import { startPrWebhookFreshness } from './pr-webhook-freshness.js';
import { lookAtSleep } from './project-sleep.js';

/** Starts the services; returns one stop for all of them. */
export function startGitHubQuotaServices(options: { readonly isPeerDashboard: boolean }): () => void {
  const { isPeerDashboard } = options;
  answerGhApiReadsInProcess(); // PAN-5972
  const stopConnection = isPeerDashboard ? null : startGitHubConnection();
  const socket = isPeerDashboard ? null : startGitHubSocket().catch((error: unknown) => {
    console.warn(`[github-socket] could not bind it: ${error instanceof Error ? error.message : String(error)}`);
    return null;
  });
  const stops = [
    startPrWebhookFreshness({ isPeerDashboard }),
    isPeerDashboard ? () => undefined : startGitHubQuotaPublisher(),
    isPeerDashboard ? () => undefined : startGitHubQuotaTelemetry(),
    isPeerDashboard ? () => undefined : startEventRecords(),
    registerGitHubRateLimitedTelemetry(),
    startGitHubStateService({ isPeerDashboard }, {
      // The first pulse leaves out what rests (PAN-7684), and begins with the projects where work goes on (PAN-7683).
      beforeStart: async () => { await Promise.all([lookAtSleep(), lookAtCheckPlans()]); },
    }),
    isPeerDashboard ? () => undefined : startOpenProjectPulse(),
    startPrStateFreshness(),
  ];
  return () => {
    for (const stop of stops) stop();
    void socket?.then((stopSocket) => stopSocket?.());
    void stopConnection?.();
  };
}
