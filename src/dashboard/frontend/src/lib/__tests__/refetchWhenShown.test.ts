// PAN-7177: a server event makes a visible tab read at once, and a hidden tab read once when it is shown.
import { QueryClient, QueryObserver, type QueryKey } from '@tanstack/react-query';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { refetchWhenShown } from '../refetchWhenShown';

let visibility: DocumentVisibilityState = 'visible';
let client: QueryClient;
let stops: Array<() => void>;

function show(state: DocumentVisibilityState): void {
  visibility = state;
  document.dispatchEvent(new Event('visibilitychange', { bubbles: true }));
}

/** An open component that shows `queryKey`; resolves its reads after 100 ms. */
function observe(queryKey: QueryKey, options: { refetchOnWindowFocus?: boolean } = {}) {
  const read = vi.fn(() => new Promise<string>((resolve) => { setTimeout(() => resolve('answer'), 100); }));
  const observer = new QueryObserver(client, { queryKey, queryFn: read, ...options });
  stops.push(observer.subscribe(() => undefined));
  return read;
}

beforeEach(async () => {
  vi.useFakeTimers();
  visibility = 'visible';
  vi.spyOn(document, 'visibilityState', 'get').mockImplementation(() => visibility);
  client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
  // As the page's provider does: React Query's own refetch on return to the tab is on.
  client.mount();
  stops = [() => client.unmount()];
});

afterEach(() => {
  for (const stop of stops) stop();
  client.clear();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

describe('refetchWhenShown', () => {
  it('reads at once in a visible tab', async () => {
    const read = observe(['list']);
    await vi.advanceTimersByTimeAsync(200);
    refetchWhenShown(client, { queryKey: ['list'] });
    await vi.advanceTimersByTimeAsync(200);
    expect(read).toHaveBeenCalledTimes(2);
  });

  it('reads nothing in a hidden tab, then each query once when it is shown', async () => {
    const list = observe(['list']);
    const other = observe(['other']);
    // This one never refetches on return by itself.
    const quiet = observe(['quiet'], { refetchOnWindowFocus: false });
    await vi.advanceTimersByTimeAsync(200);
    show('hidden');
    for (let event = 0; event < 5; event++) {
      refetchWhenShown(client, { queryKey: ['list'] });
      refetchWhenShown(client, { queryKey: ['quiet'] });
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(list).toHaveBeenCalledTimes(1);
    expect(quiet).toHaveBeenCalledTimes(1);

    show('visible');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(list).toHaveBeenCalledTimes(2);
    expect(quiet).toHaveBeenCalledTimes(2);
    // Read less than 30 s ago, and no event named it.
    expect(other).toHaveBeenCalledTimes(1);

    // The events of the first absence are done with.
    show('hidden');
    show('visible');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it.each([['its own key', { queryKey: ['list'] }], ['every query', {}]])('reads on return although an event wrote to the list meanwhile: %s', async (_what, filters) => {
    const list = observe(['list']);
    await vi.advanceTimersByTimeAsync(200);
    show('hidden');
    refetchWhenShown(client, filters);
    // As a session's status change does. React Query then takes the data for new.
    client.setQueryData(['list'], 'patched');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(list).toHaveBeenCalledTimes(1);
    show('visible');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(list).toHaveBeenCalledTimes(2);
  });

  it('without a key, reads every query on screen once when the tab is shown', async () => {
    const list = observe(['list']);
    const other = observe(['other']);
    await vi.advanceTimersByTimeAsync(200);
    show('hidden');
    refetchWhenShown(client);
    refetchWhenShown(client, { queryKey: ['list'] });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(list).toHaveBeenCalledTimes(1);
    show('visible');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(list).toHaveBeenCalledTimes(2);
    expect(other).toHaveBeenCalledTimes(2);
  });
});
