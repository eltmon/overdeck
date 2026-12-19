import { useEffect } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { BACKEND_RECONNECTED_EVENT } from '../../lib/backendConnectionEvents';
import { requestFullQueryRefresh } from '../../lib/fullQueryRefresh';

/**
 * Refetch every query after EventRouter's settled re-bootstrap (`overdeck:reconnected`).
 * PAN-6720: coalesced with BackendConnectionBoundary's outage refresh.
 */
export function useReconnectQueryRefresh(queryClient: QueryClient): void {
  useEffect(() => {
    const handler = () => requestFullQueryRefresh(queryClient, 'transport reconnected');
    window.addEventListener(BACKEND_RECONNECTED_EVENT, handler);
    return () => window.removeEventListener(BACKEND_RECONNECTED_EVENT, handler);
  }, [queryClient]);
}
