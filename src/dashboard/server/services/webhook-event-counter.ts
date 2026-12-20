/**
 * PAN-6889: accepted GitHub webhook deliveries per minute, by repository and
 * event. One pull request in CI sends dozens of `check_run` events, so the
 * route logs a count for each minute instead of a line for each delivery.
 *
 * There is no timer: the first delivery after a minute has passed prints the
 * minute that ended, so a quiet dashboard prints nothing. The same scheme as
 * `src/lib/gitlab-quota/call-counter.ts`.
 */
const WINDOW_MS = 60_000;

let windowStart = 0;
/** repository → event → deliveries in this window. */
let counts = new Map<string, Map<string, number>>();

/** Highest count first, then by name, so equal counts always print in one order. */
function byCountThenName(a: [string, number], b: [string, number]): number {
  return b[1] - a[1] || a[0].localeCompare(b[0]);
}

function summaryLine(): string {
  const totals = [...counts].map(([repository, events]): [string, number] =>
    [repository, [...events.values()].reduce((sum, count) => sum + count, 0)]);
  const total = totals.reduce((sum, [, count]) => sum + count, 0);
  const parts = totals.sort(byCountThenName).map(([repository]) => {
    const events = [...(counts.get(repository) ?? [])].sort(byCountThenName);
    return `${repository} ${events.map(([event, count]) => `${event}=${count}`).join(', ')}`;
  });
  return `[webhook] ${total} events in 60s: ${parts.join('; ')}`;
}

/** Count one accepted delivery; prints the previous minute when it has ended. */
export function countWebhookEvent(eventType: string, repository: string): void {
  const now = Date.now();
  if (now - windowStart >= WINDOW_MS) {
    if (counts.size > 0) console.log(summaryLine());
    counts = new Map();
    windowStart = now;
  }
  const events = counts.get(repository) ?? new Map<string, number>();
  events.set(eventType, (events.get(eventType) ?? 0) + 1);
  counts.set(repository, events);
}

/** Test seam. */
export function _resetWebhookEventCounterForTests(): void {
  windowStart = 0;
  counts = new Map();
}
