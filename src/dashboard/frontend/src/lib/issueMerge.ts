/**
 * PAN-8025: the one merge question. Every button with which a person merges one issue goes through here: it asks first,
 * then says in one toast per issue whether the merge started. The merge itself is reported by the server later.
 *
 * A merge that the Flywheel, auto-merge or the merge train does by itself does not pass here, and asks nothing.
 */
import { MutationObserver, useIsMutating, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useConfirm } from '../components/DialogProvider';
import { refreshDashboardState } from './refresh-dashboard-state';
import { recoveryFromBody, StartBlockHandoff, useResumeRecovery } from './resumeRecovery';
import { capture, captureException } from './telemetry';
import { dashboardMutationJsonHeaders } from './wsTransport';

export type MergeOutcome = 'started' | 'running' | 'recovery' | 'declined' | 'failed';
export interface MergeDeps { queryClient: QueryClient; confirm: ReturnType<typeof useConfirm> }

export const mergeIssueKey = (issueId: string) => ['merge-issue', issueId.toUpperCase()] as const;

/** A toast with a known ID keeps what the state before it set, so each state names all of it. */
const PLAIN = { description: undefined, duration: undefined, closeButton: undefined };

function parseBody(text: string): { error?: string; message?: string } | null {
  try { return JSON.parse(text) as { error?: string; message?: string }; } catch { return null; }
}

/** Resolves with what the server says about a merge that waits for another one. */
async function sendMerge(issueId: string): Promise<string | undefined> {
  const response = await fetch(`/api/issues/${encodeURIComponent(issueId)}/merge`, {
    method: 'POST',
    credentials: 'include',
    headers: await dashboardMutationJsonHeaders(),
    body: '{}',
  });
  if (response.ok) {
    const accepted = await response.json().catch(() => null) as { outcome?: string; message?: string } | null;
    return accepted?.outcome === 'queued' ? accepted.message : undefined;
  }
  const text = await response.text();
  const body = parseBody(text);
  const recovery = response.status === 409 ? recoveryFromBody(body) : null;
  if (recovery) {
    useResumeRecovery.getState().openRecovery({ ...recovery, issueId });
    throw new StartBlockHandoff();
  }
  const plain = text && text.length < 200 && !body ? text : undefined;
  throw new Error(body?.error ?? body?.message ?? plain ?? `Overdeck answered with ${response.status}.`);
}

/** Asks, and sends the merge after the confirmation. Never rejects. */
export async function requestIssueMerge({ queryClient, confirm }: MergeDeps, issueId: string): Promise<MergeOutcome> {
  const isRunning = () => queryClient.isMutating({ mutationKey: mergeIssueKey(issueId), exact: true }) > 0;
  if (isRunning()) return 'running';
  const yes = await confirm({
    title: `Merge ${issueId} to main?`,
    message: 'Overdeck checks the review and the tests once more, then merges. This cannot be taken back with one click.',
    confirmLabel: 'Merge to main',
  });
  if (!yes) return 'declined';
  if (isRunning()) return 'running';

  const id = `merge-${issueId.toUpperCase()}`;
  toast.loading(`Merging ${issueId}…`, { ...PLAIN, id });
  const observer = new MutationObserver<string | undefined, Error, void>(queryClient, {
    mutationKey: mergeIssueKey(issueId),
    mutationFn: () => sendMerge(issueId),
    // Pending until the read model knows of the merge, so that the button does not offer it again.
    onSuccess: () => refreshDashboardState(queryClient),
    networkMode: 'always',
    retry: false,
  });
  try {
    const queued = await observer.mutate();
    capture('issue_merged', { merge_kind: 'pipeline' });
    toast.success(`The merge of ${issueId} has started.`, { ...PLAIN, id, description: queued });
    return 'started';
  } catch (error) {
    if (error instanceof StartBlockHandoff) {
      toast.dismiss(id);
      return 'recovery';
    }
    captureException(error, { action: 'merge' });
    // `fetch` rejects with a TypeError when nothing answers.
    const description = error instanceof TypeError ? 'Overdeck did not answer.' : (error as Error).message;
    toast.error(`${issueId} was not merged`, { id, description, duration: Infinity, closeButton: true });
    return 'failed';
  } finally {
    observer.reset();
  }
}

/** A merge of the issue was sent and is not answered yet, whichever button sent it. */
export function useMergePending(issueId: string): boolean {
  return useIsMutating({ mutationKey: mergeIssueKey(issueId), exact: true }) > 0;
}

/** For a Merge button of one issue. */
export function useMergeIssue(issueId: string): { merge: () => Promise<MergeOutcome>; pending: boolean } {
  const queryClient = useQueryClient();
  const confirm = useConfirm();
  return { merge: () => requestIssueMerge({ queryClient, confirm }, issueId), pending: useMergePending(issueId) };
}
