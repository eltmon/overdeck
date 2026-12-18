/**
 * PAN-6480: the tracker's open/closed answer for many issues at once. One pass
 * over `IssueDataService.getCachedTrackerIssues()` with `getTrackerIssue`'s own
 * `open` rule, so `GET /api/agents` never runs a linear `getTrackerIssue` scan
 * per agent. Backfilled issues are not in the cached rows and read as unknown.
 */
import { getCanonicalStatus } from './issue-status-mapping.js';

export interface TrackerIssueRows {
  getCachedTrackerIssues(): readonly unknown[];
}

export function buildTrackerOpenIndex(source: TrackerIssueRows): Map<string, boolean> {
  const index = new Map<string, boolean>();
  for (const raw of source.getCachedTrackerIssues()) {
    const issue = raw as { identifier?: unknown; state?: string; canonicalStatus?: string; status?: string; stateType?: string } | null;
    const id = typeof issue?.identifier === 'string' ? issue.identifier.toUpperCase() : '';
    if (!id || index.has(id)) continue;
    const canonical = getCanonicalStatus(issue!.state ?? issue!.canonicalStatus ?? issue!.status, issue!.stateType);
    index.set(id, canonical !== 'done' && canonical !== 'canceled');
  }
  return index;
}
