/**
 * PAN-8319: the result of a thing, as the server tells it: what there is, the tab that shows it, and the way into the
 * person's own browser.
 */
import { keepPreviousData, useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { ThingResult } from '@overdeck/contracts';
import { fetchWithTimeout } from '../../../lib/apiFetch';
import { dashboardMutationJsonHeaders } from '../../../lib/wsTransport';

/** Two answers this far apart have to say that the turn has ended (D-13). */
const ENDED_CHECK_MS = 2_000;
const GETTING_POLL_MS = 5_000;

const resultUrl = (name: string) => `/api/conversations/${encodeURIComponent(name)}/result`;

export const thingResultQueryKey = (name: string) => ['thing-result', name] as const;

/** Null: no simple thing. */
async function fetchThingResult(name: string, signal?: AbortSignal): Promise<ThingResult | null> {
  const response = await fetchWithTimeout(resultUrl(name), { signal });
  if (response.status === 404) return null;
  if (!response.ok) throw new Error(`GET ${resultUrl(name)} failed: ${response.status}`);
  return response.json();
}

export function thingResultQuery(name: string) {
  return {
    queryKey: thingResultQueryKey(name),
    queryFn: ({ signal }: { signal: AbortSignal }) => fetchThingResult(name, signal),
    staleTime: Infinity,
    retry: 2,
    retryDelay: 700,
  };
}

async function post(url: string): Promise<Response> {
  const response = await fetch(url, { method: 'POST', headers: await dashboardMutationJsonHeaders() });
  if (!response.ok) throw new Error(`POST ${url} failed: ${response.status}`);
  return response;
}

/**
 * Whether the turn has really ended. `turn`: a key of the finished transcript, null while it shows work. Then the
 * newest result replaces the one on the page, so an unfinished page never does.
 */
export function useTurnEnded(name: string, turn: string | null): boolean {
  const queryClient = useQueryClient();
  const { data: times = 0 } = useQuery({
    queryKey: ['thing-result-ended', name, turn],
    enabled: turn !== null,
    staleTime: Infinity,
    queryFn: async ({ signal, queryKey }) => {
      const result = await fetchThingResult(name, signal);
      const said = result?.ended ? (queryClient.getQueryData<number>(queryKey) ?? 0) + 1 : 0;
      if (said >= 2) queryClient.setQueryData(thingResultQueryKey(name), result);
      return said;
    },
    refetchInterval: ({ state }) => ((state.data ?? 0) >= 2 ? false : ENDED_CHECK_MS),
  });
  return turn !== null && times >= 2;
}

/** Asks again while the viewer is on its way. */
export function useViewerArrival(name: string, result: ThingResult): void {
  useQuery({
    ...thingResultQuery(name),
    refetchInterval: result.page && result.viewer === 'getting' ? GETTING_POLL_MS : false,
  });
}

/** The tab that shows this version. While the next version loads, the old tab stays. */
export function useResultTab(name: string, version: string | null) {
  const { data, isError, refetch } = useQuery({
    queryKey: ['thing-result-tab', name, version],
    enabled: version !== null,
    staleTime: Infinity,
    gcTime: 0,
    retry: 1,
    placeholderData: keepPreviousData,
    queryFn: async () => (await (await post(`${resultUrl(name)}/tab`)).json() as { tabId: string }).tabId,
  });
  return { tabId: data ?? null, failed: isError, again: () => { void refetch(); } };
}

export function useOpenResult(name: string) {
  return useMutation({ mutationFn: () => post(`${resultUrl(name)}/open`) });
}
