import type { DefaultOptions } from '@tanstack/react-query';

/**
 * Retry on transient network errors (PAN-207: ERR_NETWORK_CHANGED)
 *
 * Docker network operations during workspace/container creation can
 * briefly disrupt browser TCP connections. Retry automatically.
 */
export function isNetworkError(error: unknown): boolean {
  if (error instanceof TypeError) {
    const msg = error.message.toLowerCase();
    return msg.includes('failed to fetch') || msg.includes('networkerror') || msg.includes('network request failed');
  }
  return false;
}

/**
 * PAN-6446: polling is opt-in per query; WebSocket events and invalidation
 * drive freshness. A query that shows live server state on a long-lived
 * surface, with no other poller on its key and no invalidation path, sets its
 * own `refetchInterval`.
 */
export const DEFAULT_QUERY_CLIENT_OPTIONS = {
  queries: {
    refetchInterval: false,
    staleTime: 30_000,                  // Data considered fresh for 30s
    refetchIntervalInBackground: false, // Don't poll when tab is hidden
    retry: (failureCount: number, error: unknown) => isNetworkError(error) && failureCount < 3,
  },
  mutations: {
    retry: (failureCount: number, error: unknown) => isNetworkError(error) && failureCount < 3,
    retryDelay: (attemptIndex: number) => Math.min(1000 * 2 ** attemptIndex, 8000),
  },
} satisfies DefaultOptions;
