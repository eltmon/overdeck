import type { ReactNode } from 'react';

import { openIssueFromClick, type IssueTarget } from '../../lib/openIssue';
import { cn } from '../../lib/utils';
import { IssuePeek } from '../issue-detail/IssuePeek';

/**
 * An issue as a button (PAN-8027): a click opens the drawer over the current page, and resting on it shows the hover
 * card. The click does not reach a row around it. In a table put it inside the cell: the hover card adds a `div`.
 */
export function IssueOpener({ issueId, tab, agentId, trackerUrl, children, className, title, 'aria-label': ariaLabel, 'data-testid': testId }: IssueTarget & {
  issueId: string;
  children?: ReactNode;
  className?: string;
  title?: string;
  'aria-label'?: string;
  'data-testid'?: string;
}) {
  return (
    <IssuePeek issueId={issueId}>
      <button
        type="button"
        title={title}
        aria-label={ariaLabel}
        data-testid={testId}
        className={cn('text-left hover:underline', className)}
        onClick={(event) => {
          event.stopPropagation();
          openIssueFromClick(issueId, { tab, agentId, trackerUrl });
        }}
      >
        {children ?? issueId}
      </button>
    </IssuePeek>
  );
}
