/** The full read of one project's books, shared by the page and the resolver of its links (PAN-7687). */
import { useQuery } from '@tanstack/react-query';

import { orderBookRequest } from './orderBookApi';
import type { OrderBookView } from './types';

export interface OrdersPayload {
  books: OrderBookView[];
  project?: string;
  projectName?: string | null;
}

export const ORDERS_REFETCH_MS = 15_000;
export const PROJECT_READS = ['order-books', 'page'] as const;

/** The full books of one project; null reads the server's own project. */
export function useProjectBooks(project: string | null, enabled: boolean) {
  return useQuery<OrdersPayload>({
    queryKey: [...PROJECT_READS, project],
    queryFn: async () => {
      const payload = await orderBookRequest<OrdersPayload>('/api/orders', project);
      return { ...payload, project: payload.project ?? project ?? undefined };
    },
    refetchInterval: ORDERS_REFETCH_MS,
    enabled,
  });
}

/** Whether an answer can be judged: one kept from an earlier visit cannot while a new one is on its way. */
export function isSettled(query: { isFetchedAfterMount: boolean; isFetching: boolean }): boolean {
  return query.isFetchedAfterMount || !query.isFetching;
}
