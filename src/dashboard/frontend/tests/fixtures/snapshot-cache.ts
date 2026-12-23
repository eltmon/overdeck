/**
 * PAN-7049: the snapshot seed for a spec that closes `/ws/rpc`. Such a page never gets a live
 * snapshot, so without a cached one a single slow `/api/health` probe makes
 * `BackendConnectionBoundary` replace the whole route with the first-load screen. Call it before
 * `goto`. A spec that needs issues or agents in the store seeds its own snapshot instead
 * (`project-home.ts`).
 */
import type { Page } from '@playwright/test';
import type { DashboardSnapshot } from '@overdeck/contracts';

export async function seedEmptySnapshot(page: Page): Promise<void> {
  const timestamp = new Date().toISOString();
  const data: DashboardSnapshot = {
    sequence: 1, timestamp, agents: [], specialists: [], derivedIssueStates: [], backendPanes: [], issues: [],
  };
  await page.addInitScript(
    (entry) => localStorage.setItem('pan-snapshot-cache-v1', JSON.stringify(entry)),
    // Explicit: an empty issue list with no flag reads as stripped (`loadSnapshotCacheEntry`).
    { data, timestamp, issuesStripped: false },
  );
}
