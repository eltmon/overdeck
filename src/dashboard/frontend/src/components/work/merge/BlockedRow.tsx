/** An issue whose pull request cannot be merged now: its checks failed, or it conflicts with main (PAN-8036). */
import { XCircle } from 'lucide-react';
import type { DerivedIssueState } from '../../../types';
import { MergeRow, type MergeRowIssue } from './MergeRow';

export function BlockedRow({ pr, ...issue }: MergeRowIssue & { pr: DerivedIssueState['pr'] }) {
  const reasons = [
    ...(pr?.checks === 'red' ? ['Checks failed'] : []),
    ...(pr?.mergeable === false ? ['Conflicts with main'] : []),
  ];
  return (
    <MergeRow
      {...issue}
      testId={`merge-blocked-${issue.issueId}`}
      facts={(
        <p className="mt-1 flex flex-wrap gap-x-3 gap-y-1 text-xs text-destructive-foreground">
          {reasons.map((reason) => (
            <span key={reason} className="inline-flex items-center gap-1"><XCircle aria-hidden className="h-3 w-3" />{reason}</span>
          ))}
        </p>
      )}
    />
  );
}
