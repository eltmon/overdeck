/**
 * PAN-8025: the one merge question. Every button with which a person merges one issue goes through here: it asks first,
 * then says in one toast per issue whether the merge started. The merge itself is reported by the server later.
 *
 * A merge that the Flywheel, auto-merge or the merge train does by itself does not pass here, and asks nothing.
 */
import type { DerivedIssueState } from '@overdeck/contracts';
import { MutationObserver, useIsMutating, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { toast } from 'sonner';
import { useConfirm } from '../components/DialogProvider';
import { derivedForIssue } from './pipeline-state';
import { pullRequestNames } from './pullRequestNames';
import { refreshDashboardState } from './refresh-dashboard-state';
import { recoveryFromBody, StartBlockHandoff, useResumeRecovery } from './resumeRecovery';
import { useDashboardStore } from './store';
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

const CHECKED_ONCE_MORE = 'Overdeck checks the review and the tests once more, then merges.';

/** The texts of the question. An issue with several open pull requests names each of them (PAN-8036). */
export function mergeQuestion(issueId: string, derived: DerivedIssueState | undefined): { title: string; message: string; confirmLabel: string; focusCancel: true } {
  const urls = derived?.pr?.openPrUrls ?? [];
  const count = Math.max(urls.length, (derived?.requiredCount ?? 0) - (derived?.landedCount ?? 0));
  if (count < 2) {
    return {
      title: `Merge ${issueId} to main?`,
      message: `${CHECKED_ONCE_MORE} This cannot be taken back with one click.`,
      confirmLabel: 'Merge to main',
      focusCancel: true,
    };
  }
  const unread = count - urls.length;
  const lines = pullRequestNames(urls).map((name) => `• ${name}`);
  if (urls.length === 0) lines.push(`• ${unread} pull requests that Overdeck could not read`);
  else if (unread > 0) lines.push(`• ${unread} more that Overdeck could not read`);
  return {
    title: `Merge the ${count} pull requests of ${issueId}?`,
    message: `This merges:\n${lines.join('\n')}\n\n${CHECKED_ONCE_MORE} It stops at the first one that does not merge. What is merged cannot be taken back with one click.`,
    confirmLabel: `Merge ${count} pull requests`,
    focusCancel: true,
  };
}

/** Asks, and sends the merge after the confirmation. Never rejects. */
export async function requestIssueMerge({ queryClient, confirm }: MergeDeps, issueId: string): Promise<MergeOutcome> {
  const isRunning = () => queryClient.isMutating({ mutationKey: mergeIssueKey(issueId), exact: true }) > 0;
  if (isRunning()) return 'running';
  const derived = derivedForIssue(useDashboardStore.getState().derivedIssueStateByIssueId, { identifier: issueId });
  const yes = await confirm(mergeQuestion(issueId, derived));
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
