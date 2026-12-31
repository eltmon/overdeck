/** The one line about trouble on the first screens (PAN-8315); see `troubleLine.ts` for the words. */
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { DISK_ALERT_QUERY_KEY, fetchDiskAlert } from '../../../lib/diskAlert';
import { usePageStatusPolling } from '../../../lib/pageStatusPush';
import { useDashboardStore } from '../../../lib/store';
import { retryConnection, useConnectionStatus } from '../../ConnectionStatus';
import { useSetupInstalls } from '../useSetupInstalls';
import { SIMPLE_BUTTON } from './simpleButtons';
import { failedParts, simpleTrouble } from './troubleLine';

/** `stepsShown`: the help answer is on, and its step for the parts has the button that gets them again. */
export function SimpleTrouble({ stepsShown = false }: { stepsShown?: boolean }) {
  const queryClient = useQueryClient();
  const shutdown = useDashboardStore((state) => state.shutdown ?? null);
  const connection = useConnectionStatus({})?.phase ?? null;
  const { data: disk } = useQuery({
    queryKey: DISK_ALERT_QUERY_KEY,
    queryFn: ({ signal }) => fetchDiskAlert(signal),
    ...usePageStatusPolling('diskAlert', 10_000),
    retry: false,
  });
  const { targets, install } = useSetupInstalls();
  const trouble = simpleTrouble({ shutdown, connection, disk: disk?.level, targets });
  if (!trouble) return null;

  const { line } = trouble;
  const button = stepsShown && trouble.button?.does === 'install' ? undefined : trouble.button;
  const act = () => {
    if (button?.does === 'reconnect') retryConnection(queryClient);
    else if (button?.does === 'reload') window.location.reload();
    else for (const part of failedParts(targets)) install(part);
  };
  return (
    <div role="status" data-component="simple-trouble" className="flex flex-wrap items-center gap-x-4 gap-y-2">
      <p>{line}</p>
      {button && <button type="button" className={SIMPLE_BUTTON} onClick={act}>{button.label}</button>}
    </div>
  );
}
