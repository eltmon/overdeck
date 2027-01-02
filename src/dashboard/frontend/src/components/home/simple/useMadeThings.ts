/** PAN-8320: what was made in the simple view, as the server tells it. Only Home needs it, so it asks and nothing is pushed. */
import { useQuery } from '@tanstack/react-query';
import type { MadeThings } from '@overdeck/contracts';
import { fetchWithTimeout } from '../../../lib/apiFetch';

const BUSY_POLL_MS = 3_000;
const POLL_MS = 15_000;

async function fetchMadeThings(signal: AbortSignal): Promise<MadeThings> {
  const response = await fetchWithTimeout('/api/things', { signal });
  if (!response.ok) throw new Error(`GET /api/things failed: ${response.status}`);
  return response.json();
}

export function useMadeThings() {
  return useQuery({
    queryKey: ['made-things'],
    queryFn: ({ signal }) => fetchMadeThings(signal),
    retry: false,
    refetchOnMount: 'always',
    refetchOnWindowFocus: 'always',
    refetchInterval: ({ state }) =>
      (state.data?.things.some(({ working, pictureComes }) => working || pictureComes) ? BUSY_POLL_MS : POLL_MS),
  });
}
