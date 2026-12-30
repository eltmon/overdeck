/**
 * PAN-8031 — the line above the views of the tab Changes: can the work merge, is
 * it pushed, how far is it from its target branch, and which merge batch is it in.
 *
 * What Overdeck does not know is left out. A merged issue has no branch facts but
 * the name: the forge deletes its branch, so "Not pushed" would be a false alarm.
 * An issue over several repositories has these facts in the tab Repositories.
 */
import type { ReactNode } from 'react';

import { useDerivedIssueState } from '../../lib/store';
import { cn } from '../../lib/utils';
import { issueWorkspaceRows, useWorkspaceRegistry } from '../frame/workspaceRegistry';
import { mergeabilityText } from '../workspace/ticketWorkspaceText';
import { targetText, useWorkspaceGitState } from '../workspace/workspaceGitState';
import { useIsSpanningIssue } from './MemberChanges';
import { useUatTrainMembership } from './useUatTrainMembership';

const Fact = ({ className, children }: { className?: string; children: ReactNode }) => (
  <span className={cn('min-w-0 [overflow-wrap:anywhere]', className)}>{children}</span>
);

export function IssueMergeFacts({ issueId }: { issueId: string }) {
  const derived = useDerivedIssueState(issueId);
  const spanning = useIsSpanningIssue(issueId);
  const workspace = issueWorkspaceRows(useWorkspaceRegistry(), issueId)[0];
  const batch = useUatTrainMembership().get(issueId.toUpperCase());

  const pr = derived?.staysLocal ? undefined : derived?.pr;
  const review = derived?.staysLocal ? derived.localReview : pr;
  const merged = review?.merged === true;
  const branch = derived?.branch;
  const open = !spanning && !merged;
  const target = useWorkspaceGitState(open && workspace ? workspace.id : null)?.target;

  if (!batch && (spanning || (!review && !branch && !target))) return null;
  return (
    <div data-testid="issue-merge-facts" className="mb-[12px] flex flex-wrap gap-x-[14px] gap-y-[2px] text-[12px] text-muted-foreground">
      {!spanning && review ? <Fact className="font-medium text-foreground">{merged ? 'Merged' : mergeabilityText(review.mergeable)}</Fact> : null}
      {!spanning && pr ? <a href={pr.url} target="_blank" rel="noreferrer" className="text-primary-ink hover:underline">#{pr.number}</a> : null}
      {!spanning && branch ? <Fact className="font-mono-ui">{branch.name}</Fact> : null}
      {open && branch && !derived?.staysLocal ? <Fact>{branch.pushed ? 'Pushed' : 'Not pushed'}</Fact> : null}
      {/* 0 can also mean that nobody counted them. */}
      {open && branch && branch.aheadOfMain > 0 ? <Fact>{branch.aheadOfMain} {branch.aheadOfMain === 1 ? 'commit' : 'commits'} ahead</Fact> : null}
      {open && target ? <Fact className={target.behind ? 'text-warning-foreground' : undefined}>{targetText(target)}</Fact> : null}
      {batch ? <Fact>In merge batch {batch.name}, {batch.order} of {batch.total}</Fact> : null}
    </div>
  );
}
