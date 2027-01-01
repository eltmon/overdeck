/**
 * PAN-8036: the two force questions. Force approve and force merge act on the pull requests of an issue without the steps
 * of Overdeck, so each asks for a typed word first, like "Reset to Todo" and "Cancel issue", and says what it skips. Work, Merge and Danger in the menu of an issue both go through here.
 *
 * The normal merge, with its own question, is `issueMerge.ts`.
 */
import { parsePullRequestRef, type DerivedIssueState } from '@overdeck/contracts';
import { MutationObserver, useIsMutating } from '@tanstack/react-query';
import { toast } from 'sonner';
import { forgeApprove, forgeMerge } from '../components/awaitingMergeApi';
import type { MergeDeps } from './issueMerge';
import { derivedForIssue } from './pipeline-state';
import { openPullRequests, pullRequestNames } from './pullRequestNames';
import { refreshDashboardState } from './refresh-dashboard-state';
import { useDashboardStore } from './store';
import { capture, captureException } from './telemetry';

export type ForceOutcome = 'done' | 'running' | 'declined' | 'failed';
interface ForceQuestion { title: string; message: string; confirmLabel: string; requiredText: string; variant?: 'destructive'; focusCancel?: boolean }

export const forceIssueKey = (issueId: string) => ['force-issue', issueId.toUpperCase()] as const;

/** A toast with a known ID keeps what the state before it set, so each state names all of it. */
const PLAIN = { description: undefined, descriptionClassName: undefined, duration: undefined, closeButton: undefined };
const STAYS = { descriptionClassName: 'whitespace-pre-line', duration: Infinity, closeButton: true };

const derivedOf = (issueId: string) => derivedForIssue(useDashboardStore.getState().derivedIssueStateByIssueId, { identifier: issueId });
const and = (words: readonly string[]) => (words.length < 2 ? words.join('') : `${words.slice(0, -1).join(', ')} and ${words.at(-1)}`);
const forgeOf = (url: string) => parsePullRequestRef(url)?.forge ?? 'github';

/** "#12 on GitHub", or "api #12 and web !7 on GitHub and GitLab", and a sentence about the repositories that were not read. */
function target(derived: DerivedIssueState | undefined): { text: string; more: string; count: number } {
  const { urls, unread } = openPullRequests(derived);
  const more = unread === 0 ? '' : ` It also tries ${unread === 1 ? '1 repository' : `${unread} repositories`} of this issue that Overdeck could not read.`;
  const count = urls.length + unread;
  if (urls.length === 0) return { text: 'its pull request', more, count };
  const services = [...new Set(urls.map((url) => (forgeOf(url) === 'gitlab' ? 'GitLab' : 'GitHub')))];
  return { text: `${and(pullRequestNames(urls))} on ${and(services)}`, more, count };
}

export function forceApproveQuestion(issueId: string, derived: DerivedIssueState | undefined): ForceQuestion {
  const { text, more } = target(derived);
  return {
    title: `Force approve ${issueId}?`,
    message: `This approves ${text}.${more} It skips the review by Overdeck.\n\nIt does not merge now. If this issue merges by itself, Overdeck merges it when its tests are green, and does not wait for a review that still runs. To prevent that, set it to Hold first.`,
    confirmLabel: 'Force approve',
    requiredText: 'Force approve',
    focusCancel: true,
  };
}

export function forceMergeQuestion(issueId: string, derived: DerivedIssueState | undefined): ForceQuestion {
  const { text, more, count } = target(derived);
  return {
    title: `Force merge ${issueId}?`,
    message: [
      [
        `This merges ${text} now.${more} It skips:`,
        "• Overdeck's review and tests",
        '• the update of the branch from main, and the checks after it',
        '• the cleanup after the merge: labels, the ticket, the test stack',
      ].join('\n'),
      'Still checked: the merge rules of the repository and the evidence for the acceptance criteria.',
      `${count > 1 ? 'It stops at the first one that does not merge. ' : ''}You do the cleanup yourself. This cannot be taken back with one click.`,
    ].join('\n\n'),
    confirmLabel: 'Force merge',
    requiredText: 'Force merge',
    variant: 'destructive',
  };
}

interface Force<T> {
  question: ForceQuestion;
  loading: string;
  send: () => Promise<T>;
  /** Shows the toast of an answer, and says whether everything was done. */
  answered: (result: T, id: string) => boolean;
  failedTitle: string;
  onError?: (error: unknown) => void;
}

/** Asks, and sends one request after the confirmation. Never rejects. */
async function request<T>({ queryClient, confirm }: MergeDeps, issueId: string, force: Force<T>): Promise<ForceOutcome> {
  const isRunning = () => queryClient.isMutating({ mutationKey: forceIssueKey(issueId), exact: true }) > 0;
  if (isRunning()) return 'running';
  if (!await confirm(force.question)) return 'declined';
  if (isRunning()) return 'running';

  const id = `force-${issueId.toUpperCase()}`;
  toast.loading(force.loading, { ...PLAIN, id });
  const observer = new MutationObserver<T, Error, void>(queryClient, {
    mutationKey: forceIssueKey(issueId),
    mutationFn: force.send,
    // Pending until the read model knows of it, so that the row does not offer it again.
    onSuccess: () => refreshDashboardState(queryClient),
    networkMode: 'always',
    retry: false,
  });
  try {
    return force.answered(await observer.mutate(), id) ? 'done' : 'failed';
  } catch (error) {
    force.onError?.(error);
    // `fetch` rejects with a TypeError when nothing answers.
    const description = error instanceof TypeError ? 'Overdeck did not answer.' : (error as Error).message;
    toast.error(force.failedTitle, { ...STAYS, id, description });
    return 'failed';
  } finally {
    observer.reset();
  }
}

export function requestForceApprove(deps: MergeDeps, issueId: string): Promise<ForceOutcome> {
  return request(deps, issueId, {
    question: forceApproveQuestion(issueId, derivedOf(issueId)),
    loading: `Approving ${issueId}…`,
    send: () => forgeApprove(issueId),
    answered: ({ results = [] }, id) => {
      const failed = results.filter(({ approved, noPullRequest }) => !approved && !noPullRequest);
      if (failed.length === 0 && results.length > 0 && results.every(({ noPullRequest }) => noPullRequest)) {
        toast.error(`${issueId} was not approved`, { ...STAYS, id, description: 'It has no pull request.' });
        return false;
      }
      if (failed.length === 0) {
        toast.success(`${issueId} is approved.`, { ...PLAIN, id });
        return true;
      }
      const description = failed.map(({ repoKey, error }) => `${repoKey}: ${error ?? 'no reason was given'}`).join('\n');
      toast.error(`${issueId} is not approved everywhere`, { ...STAYS, id, description });
      return false;
    },
    failedTitle: `${issueId} was not approved`,
  });
}

export function requestForceMerge(deps: MergeDeps, issueId: string): Promise<ForceOutcome> {
  const derived = derivedOf(issueId);
  return request(deps, issueId, {
    question: forceMergeQuestion(issueId, derived),
    loading: `Merging ${issueId}…`,
    send: () => forgeMerge(issueId),
    answered: (_result, id) => {
      capture('force_merge_triggered', { forge: forgeOf(derived?.pr?.url ?? '') });
      toast.success(`The forced merge of ${issueId} has started.`, { ...PLAIN, id });
      return true;
    },
    failedTitle: `${issueId} was not merged`,
    onError: (error) => captureException(error, { action: 'force_merge' }),
  });
}

/** A forced approval or merge of the issue was sent and is not answered yet, whichever button sent it. */
export function useForcePending(issueId: string): boolean {
  return useIsMutating({ mutationKey: forceIssueKey(issueId), exact: true }) > 0;
}
