/** Reads the Activity rows over HTTP into the store (PAN-6732): EventRouter does so with the snapshot, and the events keep them current. */
import type { ActivityFeedResponse } from '@overdeck/contracts';
import { fetchWithTimeout } from './apiFetch';
import { useDashboardStore } from './store';

export const ACTIVITY_FEED_QUERY_KEY = ['activity-feed'] as const;

export async function loadActivityFeed(signal: AbortSignal): Promise<true> {
  const before = useDashboardStore.getState().activityFeedByKey;
  const res = await fetchWithTimeout('/api/activity/feed', { signal });
  if (!res.ok) throw new Error(`activity feed fetch failed: ${res.status}`);
  const body = (await res.json()) as Partial<ActivityFeedResponse> | null;
  if (!Array.isArray(body?.rows)) throw new Error('activity feed fetch: malformed body');
  useDashboardStore.getState().seedActivityFeed(body.rows, before);
  return true;
}
