/**
 * PAN-5701: a signed window for GitHub App webhooks. A GitHub signature carries no timestamp, but
 * the signed body does: `check_run.completed_at`, `pull_request.updated_at` and the like. The
 * newest of those is the event's own time; a body whose newest time is older than
 * GITHUB_WEBHOOK_MAX_AGE_MS is a replay or a very late redelivery, and POST /api/webhooks/github
 * does not dispatch it. Missing webhook-driven refreshes are safe: polling refreshes PR state
 * within minutes (docs/EXTERNAL-EVENT-STREAM.md). A body with none of these times (an event type
 * this route ignores) gets no freshness check; the replay guard still applies.
 */
export const GITHUB_WEBHOOK_MAX_AGE_MS = 24 * 3_600_000;

/** The signed timestamps the dispatched event types carry, by path in the payload. */
const TIMESTAMP_PATHS: ReadonlyArray<readonly string[]> = [
  ['check_run', 'completed_at'],
  ['check_run', 'started_at'],
  ['check_suite', 'updated_at'],
  ['workflow_run', 'updated_at'],
  ['pull_request', 'updated_at'],
  ['review', 'submitted_at'],
  ['comment', 'updated_at'],
  ['issue', 'updated_at'],
  ['deployment_status', 'updated_at'],
  ['deployment_status', 'created_at'],
  ['updated_at'],
];

/** The newest signed timestamp in the payload, Unix milliseconds; null when it has none. */
export function newestSignedTimestamp(payload: unknown): number | null {
  let newest: number | null = null;
  for (const path of TIMESTAMP_PATHS) {
    let value: unknown = payload;
    for (const key of path) value = typeof value === 'object' && value !== null ? (value as Record<string, unknown>)[key] : undefined;
    if (typeof value !== 'string') continue;
    const at = Date.parse(value);
    if (Number.isFinite(at) && (newest === null || at > newest)) newest = at;
  }
  return newest;
}

/** False only when the payload carries signed times and the newest is too old. */
export function isFreshGitHubWebhook(payload: unknown, now: number): boolean {
  const newest = newestSignedTimestamp(payload);
  return newest === null || now - newest <= GITHUB_WEBHOOK_MAX_AGE_MS;
}
