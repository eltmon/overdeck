/** Closes an issue that the sequencer calls out of date, after a question. */
import type { QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import type { useConfirm } from '../components/DialogProvider';
import { refreshDashboardState } from './refresh-dashboard-state';
import { dashboardMutationJsonHeaders } from './wsTransport';

export async function closeStaleIssue({ queryClient, confirm }: { queryClient: QueryClient; confirm: ReturnType<typeof useConfirm> }, issueId: string): Promise<void> {
  const sure = await confirm({ title: `Close ${issueId}?`, message: 'The sequencer thinks this issue is out of date. Closing it closes the issue in the tracker.', confirmLabel: 'Close the issue', variant: 'destructive' });
  if (!sure) return;
  const res = await dashboardMutationJsonHeaders()
    .then((headers) => fetch(`/api/issues/${encodeURIComponent(issueId)}/close`, { method: 'POST', headers, body: '{}' }))
    .catch(() => null);
  if (res?.ok) toast.success(`${issueId} closed`);
  else toast.error(res ? `${issueId} was not closed: HTTP ${res.status}` : 'The server did not answer. Check the issue before you try again.');
  void queryClient.invalidateQueries({ queryKey: ['backlog-sequence'] });
  await refreshDashboardState(queryClient);
}
