/**
 * refetchWhenShown (PAN-7177) — the refetch after a server event, for data that
 * nobody needs while the tab is hidden.
 *
 * A visible tab reads at once. A hidden tab only marks the data as old, and reads
 * it once when it is shown, however many events came. Without this, each new
 * agent made every hidden tab download the project list and the pipeline
 * membership, and each dashboard restart made it read everything again.
 *
 * Only for refetches that an event starts. After the operator's own action, use
 * `invalidateQueries`: the page is in view then.
 */
import { hashKey, type QueryClient, type QueryFilters } from '@tanstack/react-query';

const waiting = new WeakMap<QueryClient, Map<string, QueryFilters>>();

export function refetchWhenShown(client: QueryClient, filters: QueryFilters = {}): void {
  if (document.visibilityState !== 'hidden') {
    void client.invalidateQueries(filters);
    return;
  }
  void client.invalidateQueries({ ...filters, refetchType: 'none' });
  let held = waiting.get(client);
  if (!held) {
    const all = held = new Map<string, QueryFilters>();
    waiting.set(client, all);
    const onShown = (): void => {
      if (document.visibilityState === 'hidden') return;
      document.removeEventListener('visibilitychange', onShown);
      waiting.delete(client);
      // Not only what still counts as old: an event that wrote to the data while the tab was hidden took that mark away.
      // React Query may read some of it by itself now; join that read.
      for (const each of all.values()) void client.refetchQueries({ ...each, type: 'active' }, { cancelRefetch: false });
    };
    document.addEventListener('visibilitychange', onShown);
  }
  held.set(hashKey([filters.queryKey ?? null, filters.exact ?? false]), filters);
}
