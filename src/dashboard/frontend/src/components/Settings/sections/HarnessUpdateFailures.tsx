import { useQuery } from '@tanstack/react-query';
import { fetchHarnessAutoUpdate, HARNESS_AUTO_UPDATE_QUERY_KEY, harnessUpdateRetryText } from '../../../lib/harnessAutoUpdate';
import { usePageStatusPolling } from '../../../lib/pageStatusPush';

/** PAN-6906: every failed CLI update under Coding Agents, absent when none have failed. */
export function HarnessUpdateFailures() {
  const { data } = useQuery({
    queryKey: HARNESS_AUTO_UPDATE_QUERY_KEY,
    queryFn: ({ signal }) => fetchHarnessAutoUpdate(signal),
    ...usePageStatusPolling('harnessAutoUpdate', 60_000),
    retry: false,
  });

  // A server that answers in another shape (an older peer, a catch-all route) must not crash Settings.
  if (!data || !Array.isArray(data.failedUpdates) || data.failedUpdates.length === 0) return null;

  return (
    <ul data-testid="harness-update-failures">
      {data.failedUpdates.map((failure) => (
        <li key={failure.binary} className="px-4 py-3 [overflow-wrap:anywhere]">
          <span className="text-sm font-medium text-foreground">{failure.label} update failed</span>
          <p className="text-xs text-muted-foreground mt-0.5">{failure.error}</p>
          <p className="text-xs text-muted-foreground mt-0.5">
            {harnessUpdateRetryText(failure)} To update now, run: <code>{failure.command}</code>
          </p>
        </li>
      ))}
    </ul>
  );
}
