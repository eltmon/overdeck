import type { ReactNode } from 'react';

import { openIssueFromClick, type IssueTarget } from '../../lib/openIssue';
import { cn } from '../../lib/utils';
import { IssuePeek } from '../issue-detail/IssuePeek';

export interface IssueButtonProps extends IssueTarget {
  issueId: string;
  children?: ReactNode;
  className?: string;
  title?: string;
  'aria-label'?: string;
  'data-testid'?: string;
}

/** The number or the title of an issue in a row that has the hover card itself: a click opens the drawer. */
export function IssueButton({ issueId, tab, agentId, trackerUrl, children, className, title, 'aria-label': ariaLabel, 'data-testid': testId }: IssueButtonProps) {
  return (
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
  );
}

/**
 * An issue as a button (PAN-8027): a click opens the drawer over the current page, and resting on it shows the hover
 * card. The click does not reach a row around it. In a table put it inside the cell: the hover card adds a `div`.
 */
export function IssueOpener(props: IssueButtonProps) {
  return <IssuePeek issueId={props.issueId}><IssueButton {...props} /></IssuePeek>;
}
