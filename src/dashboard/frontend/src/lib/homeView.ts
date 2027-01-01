/**
 * PAN-8315: whether Home is simple or shows everything.
 *
 * The server decides and pushes its answer with the small page statuses. Until that answer is here,
 * the attribute that the server wrote on `<html>` counts, so a new Overdeck never mounts the frame
 * first. Without both (an older server, the Vite server) Home shows everything.
 */
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import type { HomeView, HomeViewState } from '@overdeck/contracts';
import { usePageStatusPolling } from './pageStatusPush';
import { dashboardMutationJsonHeaders } from './wsTransport';

export const HOME_VIEW_QUERY_KEY = ['home-view'] as const;

const firstPaintView = (): HomeView => (document.documentElement.dataset.homeView === 'simple' ? 'simple' : 'everything');

async function readHomeView(): Promise<HomeViewState> {
  const res = await fetch('/api/home-view');
  if (!res.ok) throw new Error(`GET /api/home-view failed: ${res.status}`);
  return res.json();
}

export function useHomeView(): Pick<HomeViewState, 'view' | 'choice' | 'offerSimple'> {
  const { data } = useQuery({
    queryKey: HOME_VIEW_QUERY_KEY,
    queryFn: readHomeView,
    staleTime: 60_000,
    retry: false,
    ...usePageStatusPolling('homeView', 60_000),
  });
  return { view: data?.view ?? firstPaintView(), choice: data?.choice ?? null, offerSimple: data?.offerSimple ?? false };
}

async function storeHomeView(view: HomeView): Promise<HomeViewState> {
  const res = await fetch('/api/home-view', {
    method: 'PUT',
    headers: await dashboardMutationJsonHeaders(),
    body: JSON.stringify({ view }),
  });
  if (!res.ok) throw new Error(`PUT /api/home-view failed: ${res.status}`);
  return res.json();
}

function useHomeViewMutation<T>(mutationFn: (value: T) => Promise<HomeViewState>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSuccess: async (state) => {
      // A read that began before the change must not bring the old view back.
      await queryClient.cancelQueries({ queryKey: HOME_VIEW_QUERY_KEY });
      queryClient.setQueryData(HOME_VIEW_QUERY_KEY, state);
    },
  });
}

/** Stores the choice for the whole Overdeck. The view changes only when the server has it. */
export function useSetHomeView() {
  return useHomeViewMutation(storeHomeView);
}

/**
 * When the view is simple already, nothing is stored: a choice would keep the simple view after the first
 * project. Only the server knows it: a page can hold the view from before a change that it has not heard of.
 */
async function storeSimpleView(): Promise<HomeViewState> {
  const state = await readHomeView();
  return state.view === 'simple' ? state : storeHomeView('simple');
}

/**
 * "Back to the simple view", the one rule of the Help menu and the search window (PAN-8326). `go` stores the
 * choice, then opens Home; it rejects when that did not work.
 */
export function useGoToSimpleView(onOpenHome: () => void) {
  const { mutateAsync, isPending, isError, reset } = useHomeViewMutation<void>(storeSimpleView);
  // The promise also settles after the menu or the search window is gone; a callback of `mutate` would not run.
  const go = async (): Promise<void> => {
    await mutateAsync();
    onOpenHome();
  };
  return { go, isPending, isError, reset };
}

export const HOME_VIEW_FAILED = 'That did not work. Try again.';
