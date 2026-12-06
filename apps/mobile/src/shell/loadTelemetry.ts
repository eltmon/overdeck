/**
 * PAN-6156 WI-9: reports `phone_snapshot_loaded` the first time the phone's open machine view shows
 * cached data, and again the first time it shows live data — at most once per source per install.
 * Raw issue counts and the exact wait stay in the console only (NFR-1); only bucketed values reach
 * PostHog. `now()` and `firstLinkOpenedAt()` (from `./linkTelemetry`) are both page-relative
 * `performance.now()` milliseconds, so the live wait is their difference.
 */
import { bucketIssueCount, bucketLoadWaitMs, type PhoneSnapshotLoadedProperties, type TelemetryLinkRoute } from '@overdeck/contracts';
import { capture } from '../../../../src/dashboard/frontend/src/lib/telemetry';

export interface LoadTelemetryDeps {
  /** `currentMachineId` from `./store`. */
  currentEnvironmentId: () => string | null;
  /** `useConnectionState.subscribe`, projected to the three fields this reads. */
  subscribeConnection: (listener: (s: { hasSnapshot: boolean; liveSnapshot: boolean; cachedIssuesStripped: boolean }) => void) => () => void;
  /** Raw issue counts for the current page (never sent; only their buckets are). */
  counts: () => { issues: number; active: number };
  /** `firstLinkOpenedAt` from the installed `LinkTelemetry` (WI-5). */
  firstLinkOpenedAt: () => number | null;
  /** The route the current machine's link opened over. */
  route: () => TelemetryLinkRoute;
  /** Default: `capture('phone_snapshot_loaded', properties)`. */
  report?: (properties: PhoneSnapshotLoadedProperties) => void;
  /** Page-relative time. Default: `performance.now`. */
  now?: () => number;
  /** Default: `console.warn` with an `[overdeck] ` prefix. */
  log?: (message: string) => void;
}

export function installLoadTelemetry(deps: LoadTelemetryDeps): () => void {
  const now = deps.now ?? (() => performance.now());
  const report = deps.report ?? ((properties: PhoneSnapshotLoadedProperties) => capture('phone_snapshot_loaded', properties));
  const log = deps.log ?? ((message: string) => console.warn(`[overdeck] ${message}`));

  let cacheReported = false;
  let liveReported = false;

  function send(source: 'cache' | 'cache_stripped' | 'live', waitMs: number): void {
    const { issues, active } = deps.counts();
    const route = deps.route();
    try {
      report({
        source,
        issue_count: bucketIssueCount(issues),
        active_issue_count: bucketIssueCount(active),
        wait: bucketLoadWaitMs(waitMs),
        route,
      });
    } catch {
      // Telemetry must never break the link.
    }
    log(`snapshot ${source}: ${issues} issues, ${active} active, after ${Math.round(waitMs)} ms over ${route}`);
  }

  return deps.subscribeConnection((s) => {
    if (deps.currentEnvironmentId() === null) return;
    if (!liveReported && s.liveSnapshot) {
      liveReported = true;
      send('live', now() - (deps.firstLinkOpenedAt() ?? 0));
      return;
    }
    if (!cacheReported && s.hasSnapshot && !s.liveSnapshot) {
      cacheReported = true;
      send(s.cachedIssuesStripped ? 'cache_stripped' : 'cache', now());
    }
  });
}
