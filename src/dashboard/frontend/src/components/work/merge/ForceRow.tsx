/** An issue with an open pull request that is not ready, with the two force questions of `lib/issueForce.ts` (PAN-8036). */
import { useQueryClient } from '@tanstack/react-query';
import { ExternalLink, GitMerge, ThumbsUp } from 'lucide-react';
import { requestForceApprove, requestForceMerge, useForcePending } from '../../../lib/issueForce';
import type { DerivedIssueState } from '../../../types';
import { useConfirm } from '../../DialogProvider';
import { BUTTON_ICON, DANGER_BUTTON, PLAIN_BUTTON } from './buttons';
import { MergeRow, type MergeRowIssue } from './MergeRow';

type Pr = NonNullable<DerivedIssueState['pr']>;

/** What GitHub or GitLab says of the pull request: its review, its checks, and whether it can be merged. */
function prFacts(pr: Pr): ReadonlyArray<{ text: string; bad: boolean }> {
  const review = pr.reviewState === 'approved' ? 'approved' : pr.reviewState === 'changes-requested' ? 'asks for changes' : 'open';
  const checks = { green: 'passed', red: 'failed', pending: 'running', unknown: 'not read yet' }[pr.checks];
  const merge = pr.mergeable === null ? 'not known yet' : pr.mergeable ? 'no conflict' : 'conflicts with main';
  return [
    { text: `Review: ${review}`, bad: pr.reviewState === 'changes-requested' },
    { text: `Checks: ${checks}`, bad: pr.checks === 'red' },
    { text: `Merge: ${merge}`, bad: pr.mergeable === false },
  ];
}

export function ForceRow({ pr, ...issue }: MergeRowIssue & { pr: DerivedIssueState['pr'] }) {
  const { issueId } = issue;
  const deps = { queryClient: useQueryClient(), confirm: useConfirm() };
  const pending = useForcePending(issueId);
  return (
    <MergeRow
      {...issue}
      testId={`merge-force-${issueId}`}
      aside={pr ? <span className="font-mono text-[11px] text-muted-foreground">#{pr.number}</span> : null}
      facts={pr ? (
        <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
          {prFacts(pr).map(({ text, bad }) => <span key={text} className={bad ? 'text-destructive-foreground' : undefined}>{text}</span>)}
        </p>
      ) : null}
      actions={(
        <>
          {pr ? (
            <a className={PLAIN_BUTTON} href={pr.url} target="_blank" rel="noreferrer">
              <ExternalLink aria-hidden className={BUTTON_ICON} />View PR
            </a>
          ) : null}
          <button type="button" className={PLAIN_BUTTON} disabled={pending} onClick={() => void requestForceApprove(deps, issueId)}>
            <ThumbsUp aria-hidden className={BUTTON_ICON} />Force approve…
          </button>
          <button type="button" className={DANGER_BUTTON} disabled={pending} onClick={() => void requestForceMerge(deps, issueId)}>
            <GitMerge aria-hidden className={BUTTON_ICON} />Force merge…
          </button>
        </>
      )}
    />
  );
}
