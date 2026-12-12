import { useState, useEffect } from 'react';

/**
 * Module-level tickers shared across subscribers, one per interval.
 * No matter how many components call useSharedTick(ms), only ONE setInterval
 * runs for each distinct `ms` — every subscriber of that interval updates in
 * the same event-loop tick, so React batches the resulting setState calls
 * into a single render pass. PAN-6446: before this, the first subscriber's
 * interval won for everyone (a 30 s Pipeline tick slowed every 5 s clock).
 */
const buckets = new Map<number, { listeners: Set<() => void>; timerId: ReturnType<typeof setInterval> }>();

function subscribe(fn: () => void, intervalMs: number): () => void {
  let bucket = buckets.get(intervalMs);
  if (!bucket) {
    const listeners = new Set<() => void>();
    const timerId = setInterval(() => {
      listeners.forEach((l) => l());
    }, intervalMs);
    bucket = { listeners, timerId };
    buckets.set(intervalMs, bucket);
  }
  bucket.listeners.add(fn);
  const owned = bucket;
  return () => {
    owned.listeners.delete(fn);
    if (owned.listeners.size === 0 && buckets.get(intervalMs) === owned) {
      clearInterval(owned.timerId);
      buckets.delete(intervalMs);
    }
  };
}

/**
 * Returns a `now` Date that refreshes every `intervalMs` milliseconds (default 5 s).
 * All callers with the same interval share one timer — zero per-component
 * timer overhead.
 */
export function useSharedTick(intervalMs = 5000): Date {
  const [now, setNow] = useState(() => new Date());
  useEffect(() => subscribe(() => setNow(new Date()), intervalMs), [intervalMs]);
  return now;
}
