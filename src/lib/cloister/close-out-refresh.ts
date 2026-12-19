/**
 * The live signal a finished close-out sends the dashboard (PAN-4547: shared by
 * `pan close` and the automatic close-out patrol). Close-out runs outside the
 * dashboard process, so it appends `issue.statusChanged` through the deacon
 * event client; the read model then drops the issue from the pipeline. A
 * missed signal is repaired by boot or periodic convergence.
 */
import { getDashboardApiUrl } from '../config.js';
import { createDeaconEventClient } from './deacon-event-client.js';

export async function sendCloseOutMembershipRefresh(issueId: string): Promise<'appended' | 'duplicate' | 'failed'> {
  const timestamp = new Date().toISOString();
  try {
    return await createDeaconEventClient({
      dashboardUrl: getDashboardApiUrl(),
      appendOnceTimeoutMs: 2_000,
    }).appendOnce({
      type: 'issue.statusChanged',
      timestamp,
      payload: {
        issueId,
        status: 'Done',
        state: 'done',
        canonicalStatus: 'done',
        labels: ['closed-out'],
      },
    }, `close-out-membership-refresh:${issueId}:${timestamp}`);
  } catch {
    // Close-out is already durable; periodic convergence repairs a missed live signal.
    return 'failed';
  }
}
